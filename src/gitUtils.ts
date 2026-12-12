import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { realDirChecker } from './changelistStore';

/** Result of parsing git status --porcelain output */
export type GitStatusMap = Map<string, string>;

/** A single stash entry from git stash list */
export interface StashEntry {
	/** e.g. "stash@{0}" */
	ref: string;
	/** Commit hash of the stash */
	commit: string;
	/** Reflog subject, e.g. "On main: git-cl-stash:one:..." */
	message: string;
}

/** What identifies a changelist's stash: the fields of its stash record. */
export interface StashIdentity {
	stash_commit?: unknown;
	stash_message?: unknown;
}

/**
 * Set for commits the extension makes, so that a post-commit hook running
 * `git cl prune` leaves the changelists alone, as for `git cl commit`.
 */
export const NO_PRUNE_ENV = 'GIT_CL_NO_PRUNE';

interface ExecOptions {
	env?: NodeJS.ProcessEnv;
	/** Written to the command's stdin */
	input?: string;
}

/** Options for gitDiff */
export interface DiffOptions {
	staged?: boolean;
}

/**
 * Execute a git command using execFile (no shell) for safety.
 * All commands run with cwd set to the given directory.
 */
function execGit(args: string[], cwd: string, options: ExecOptions = {}): Promise<string> {
	// Paths are always exact: an inherited GIT_ICASE_PATHSPECS would add icase
	// even to :(literal) pathspecs, which some commands (ls-tree) reject; an
	// inherited GIT_LITERAL_PATHSPECS would read the :(literal) prefix as part
	// of the name (Git accepts more spellings of "true" than can be matched)
	const env = { ...(options.env ?? process.env) };
	delete env.GIT_ICASE_PATHSPECS;
	delete env.GIT_LITERAL_PATHSPECS;
	return new Promise((resolve, reject) => {
		// A status listing every untracked file of a large unignored tree can be long
		const child = execFile('git', args, { cwd, env, maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				const msg = stderr.trim() || stdout.trim() || error.message;
				reject(new Error(`git ${args[0]} failed: ${msg}`));
				return;
			}
			resolve(stdout);
		});
		if (options.input !== undefined) {
			// Git may exit before reading it all (EPIPE): a failure, not a crash
			child.stdin?.on('error', e => reject(new Error(`git ${args[0]} failed: could not write its input (${e.message})`)));
			child.stdin?.end(options.input);
		}
	});
}

/** The NUL-separated entries a git command prints with -z. */
async function execGitList(args: string[], cwd: string): Promise<string[]> {
	return (await execGit(args, cwd)).split('\0').filter(Boolean);
}

/** A path Git printed on a line of its own: only the line ending is removed, as a path may end in a space. */
function outputPath(output: string): string {
	return output.replace(/\r?\n$/, '');
}

/**
 * Mark paths as literal file names for Git, not pathspec patterns, so that
 * `[ab].txt` does not also match `a.txt` and a leading `:` is not magic.
 * execGit removes an inherited GIT_LITERAL_PATHSPECS, which would make Git
 * read the prefix as part of the name.
 */
export function literalPathspecs(paths: readonly string[]): string[] {
	return paths.map(p => `:(literal)${p}`);
}

/**
 * Returns the absolute path to the repository root.
 * Runs `git rev-parse --show-toplevel` from the given directory.
 */
export async function getGitRoot(cwd: string): Promise<string> {
	const output = await execGit(['rev-parse', '--show-toplevel'], cwd);
	return outputPath(output);
}

/**
 * Returns the absolute path to the common git directory.
 * In a regular repo this is `<root>/.git`, in a worktree it resolves to
 * the main repository's `.git` directory (where cl.json lives).
 */
export async function getGitCommonDir(cwd: string): Promise<string> {
	const output = await execGit(['rev-parse', '--git-common-dir'], cwd);
	const result = outputPath(output);
	// --git-common-dir may return a relative path; resolve it
	return path.resolve(cwd, result);
}

/** Returns the absolute path to this worktree's git directory. */
export async function getGitDir(cwd: string): Promise<string> {
	const output = await execGit(['rev-parse', '--git-dir'], cwd);
	return path.resolve(cwd, outputPath(output));
}

/** Absolute path of a file in the git directory, as `git rev-parse --git-path` resolves it. */
async function getGitPath(name: string, cwd: string): Promise<string> {
	return path.resolve(cwd, outputPath(await execGit(['rev-parse', '--git-path', name], cwd)));
}

/**
 * Parse the output of `git status --porcelain -z` into a map of
 * file path → 2-character status code (e.g., " M", "??", "A ").
 *
 * The -z form gives paths exactly as they are; without it Git quotes paths
 * with spaces and escapes non-ASCII characters. For a rename, the old path
 * is recorded as a staged deletion ("D "), as git-cl does, so a changelist
 * entry with the old path still has a status.
 */
export function parseGitStatus(output: string): GitStatusMap {
	const result: GitStatusMap = new Map();
	const renameSources = new Set<string>();
	const renames = new Map<string, string>();
	renameSourcesByStatus.set(result, renameSources);
	renamesByStatus.set(result, renames);
	const fields = output.split('\0');
	let i = 0;
	while (i < fields.length) {
		const field = fields[i++];
		if (field.length < 4) {
			continue; // trailing empty field
		}
		const status = field.substring(0, 2);
		const filePath = field.substring(3);
		// A rename or copy is followed by a field with the original path
		if (status.includes('R') || status.includes('C')) {
			const origPath = fields[i++];
			if (status.startsWith('R') && origPath) {
				renames.set(filePath, origPath);
				if (!result.has(origPath)) {
					result.set(origPath, 'D ');
					renameSources.add(origPath);
				}
			}
		}
		result.set(filePath, status);
		renameSources.delete(filePath); // has a status of its own
	}
	return result;
}

const renameSourcesByStatus = new WeakMap<ReadonlyMap<string, string>, Set<string>>();
const renamesByStatus = new WeakMap<ReadonlyMap<string, string>, Map<string, string>>();

/** Staged renames in a parsed status: new path → old path. */
function getRenames(status: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
	return renamesByStatus.get(status) ?? new Map();
}

/**
 * Renames of which only one side is in `files`, as git-cl notes them: a
 * commit of just these paths would commit only the addition or the deletion.
 * Returns the paths that are missing.
 */
export function findSplitRenames(files: readonly string[], status: ReadonlyMap<string, string>): { present: string; missing: string; missingIsOld: boolean }[] {
	const set = new Set(files);
	const split: { present: string; missing: string; missingIsOld: boolean }[] = [];
	for (const [newPath, oldPath] of getRenames(status)) {
		if (set.has(newPath) !== set.has(oldPath)) {
			split.push(set.has(newPath)
				? { present: newPath, missing: oldPath, missingIsOld: true }
				: { present: oldPath, missing: newPath, missingIsOld: false });
		}
	}
	return split;
}

/**
 * True if `filePath` is in the status only as the old path of a staged
 * rename. It counts as changed for changelist entries, but it is not a
 * change of its own: the rename is listed under its new path.
 */
export function isRenameSource(status: ReadonlyMap<string, string>, filePath: string): boolean {
	return renameSourcesByStatus.get(status)?.has(filePath) ?? false;
}

/**
 * Runs `git status --porcelain -z --untracked-files=all` and returns a parsed
 * map of relative file path → 2-character status code (e.g., " M", "??", "A ").
 * Untracked files are listed one by one, as git-cl lists them, rather than
 * as their untracked directory ("dir/"), so a changelist entry inside a new
 * directory has a status of its own.
 */
export async function getGitStatus(gitRoot: string): Promise<GitStatusMap> {
	return parseGitStatus(await execGit(['status', '--porcelain', '-z', '--untracked-files=all'], gitRoot));
}

/**
 * Paths with staged changes (index differs from HEAD, or any entry before the
 * first commit). Unlike the status map, this also has a path that `git rm
 * --cached` removed from the index but left in the work tree, which the
 * status map lists as untracked.
 */
export async function getStagedPaths(gitRoot: string): Promise<Set<string>> {
	try {
		return new Set(await execGitList(['diff', '--cached', '--name-only', '-z', '--no-renames', '--ignore-submodules=none'], gitRoot));
	} catch {
		return new Set(await execGitList(['ls-files', '-z'], gitRoot)); // no HEAD yet
	}
}

/**
 * Paths of the submodules: index entries of mode 160000 (gitlinks), as
 * git-cl's clutil_get_submodule_paths finds them. Empty if Git fails.
 */
export async function getSubmodulePaths(gitRoot: string): Promise<string[]> {
	try {
		const output = await execGit(['ls-files', '--stage', '-z'], gitRoot);
		const paths: string[] = [];
		for (const entry of output.split('\0')) {
			const tab = entry.indexOf('\t');
			if (tab !== -1 && entry.startsWith('160000 ')) {
				paths.push(entry.slice(tab + 1));
			}
		}
		return paths;
	} catch {
		return [];
	}
}

/** Paths in the index, as `git ls-files -z` lists them. Empty if Git fails. */
export async function getIndexPaths(gitRoot: string): Promise<string[]> {
	try {
		return await execGitList(['ls-files', '-z'], gitRoot);
	} catch {
		return [];
	}
}

/** Whether Git treats paths case-insensitively here (core.ignorecase). */
export async function gitIgnoresCase(gitRoot: string): Promise<boolean> {
	try {
		return (await execGit(['config', '--bool', 'core.ignorecase'], gitRoot)).trim() === 'true';
	} catch {
		return false;
	}
}

/** Unmerged status codes, as git-status(1) lists them. */
const UNMERGED_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);

/**
 * Paths with unresolved merge conflicts, sorted. git-cl refuses to stage,
 * unstage, commit, stash or revert while there are any, in any changelist:
 * `git add` would mark a file with conflict markers as resolved.
 */
export function findMergeConflicts(status: ReadonlyMap<string, string>): string[] {
	return [...status].filter(([, code]) => UNMERGED_CODES.has(code)).map(([p]) => p).sort();
}

/** Which of the given paths are files in HEAD. Empty before the first commit. */
export async function getPathsInHead(files: readonly string[], gitRoot: string): Promise<Set<string>> {
	if (files.length === 0) {
		return new Set();
	}
	try {
		return new Set(await execGitList(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...literalPathspecs(files)], gitRoot));
	} catch {
		return new Set();
	}
}

/** Whether `name` is a valid branch name by Git's rules (git check-ref-format --branch). */
export async function isValidBranchName(name: string, gitRoot: string): Promise<boolean> {
	try {
		await execGit(['check-ref-format', '--branch', name], gitRoot);
		return true;
	} catch {
		return false;
	}
}

/**
 * Stages the specified files via `git add`.
 * Paths are resolved relative to git root.
 */
export async function gitAdd(files: string[], gitRoot: string): Promise<void> {
	if (files.length === 0) {
		return;
	}
	await execGit(['add', '--', ...literalPathspecs(files)], gitRoot);
}

/**
 * Unstages the specified files via `git reset HEAD`.
 */
export async function gitReset(files: string[], gitRoot: string): Promise<void> {
	if (files.length === 0) {
		return;
	}
	await execGit(['reset', '--quiet', 'HEAD', '--', ...literalPathspecs(files)], gitRoot);
}

/**
 * Reverts files to HEAD via `git checkout HEAD --`.
 */
export async function gitCheckout(files: string[], gitRoot: string): Promise<void> {
	if (files.length === 0) {
		return;
	}
	await execGit(['checkout', 'HEAD', '--', ...literalPathspecs(files)], gitRoot);
}

/**
 * Commits the specified files, and only those, with the given message:
 * `git commit -- <paths>` takes their working tree content and leaves
 * whatever else is staged (for example files of other changelists) alone.
 * Files must be known to Git. A post-commit hook running `git cl prune`
 * is told to skip this commit.
 */
export async function gitCommit(files: string[], message: string, gitRoot: string): Promise<void> {
	if (files.length === 0) {
		throw new Error('No files to commit');
	}
	if (!message || message.trim().length === 0) {
		throw new Error('Commit message cannot be empty');
	}
	const env = { ...process.env, [NO_PRUNE_ENV]: '1' };
	try {
		// The message on stdin: as an argument, a long one would exceed Windows' command line limit
		await execGit(['commit', '-F', '-', '--', ...literalPathspecs(files)], gitRoot, { env, input: message });
	} catch (e: unknown) {
		// Git refuses a commit of some paths while a merge or cherry-pick is in
		// progress. Its commit must take the whole index: allowed only if the
		// changelist holds every change, so nothing else is committed with it.
		// The state files themselves: rev-parse would also accept a branch named MERGE_HEAD
		const statePaths = await Promise.all(['MERGE_HEAD', 'CHERRY_PICK_HEAD'].map(name => getGitPath(name, gitRoot)));
		if (!statePaths.some(p => fs.existsSync(p))) {
			throw e;
		}
		// Conflicts may have appeared since the caller checked (while its prompt
		// was open); update-index would mark them resolved, markers and all
		if (await hasUnmergedEntries(gitRoot)) {
			throw new Error('Merge conflicts are unresolved. Resolve them first.');
		}
		// Only staged content goes into a whole-index commit: check the index itself
		// (git status may show a staged deletion as untracked when the file is back)
		const status = await getGitStatus(gitRoot);
		const inFiles = new Set(files);
		const outside = [...await getStagedPaths(gitRoot)].filter(p => !inFiles.has(p));
		if (outside.length > 0) {
			throw new Error(
				`A merge or cherry-pick is in progress, so the commit must include all changes, also outside the changelist: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ', ...' : ''}. Finish it with git commit.`
			);
		}
		// The old path of a staged rename is staged already and no longer exists.
		// update-index stages exactly these paths: unlike git add, it does not
		// take files under a path that has become a directory.
		const toAdd = files.filter(f => !isRenameSource(status, f));
		// If the commit fails (a hook, signing), the index is put back: it may
		// hold a staged resolution that differs from the work tree
		const indexFile = await getGitPath('index', gitRoot);
		const saved = `${indexFile}.git-cl-${process.pid}-${Date.now()}`;
		fs.copyFileSync(indexFile, saved);
		try {
			if (toAdd.length > 0) {
				await execGit(['update-index', '--add', '--remove', '-z', '--stdin'], gitRoot, {
					input: toAdd.map(f => f + '\0').join(''),
				});
			}
			await execGit(['commit', '-F', '-'], gitRoot, { env, input: message });
		} catch (commitError: unknown) {
			fs.copyFileSync(saved, indexFile);
			throw commitError;
		} finally {
			fs.rmSync(saved, { force: true });
		}
	}
}

/**
 * Returns diff output for the specified files.
 * Supports --staged flag via options.
 */
export async function gitDiff(files: string[], gitRoot: string, options?: DiffOptions): Promise<string> {
	const args = ['diff'];
	if (options?.staged) {
		args.push('--staged');
	}
	if (files.length > 0) {
		args.push('--', ...literalPathspecs(files));
	}
	return execGit(args, gitRoot);
}

/**
 * Creates a stash with the given message.
 * If files are specified, only those files are stashed (using --).
 * Use includeUntracked to also stash untracked files.
 */
export async function gitStashPush(message: string, gitRoot: string, files?: string[], options?: { includeUntracked?: boolean }): Promise<void> {
	const args = ['stash', 'push', '-m', message];
	if (options?.includeUntracked) {
		args.push('--include-untracked');
	}
	if (files && files.length > 0) {
		args.push('--', ...literalPathspecs(files));
	}
	await execGit(args, gitRoot);
}

/**
 * Lists stash entries with their references, commit hashes and messages,
 * newest first. Returns null if `git stash list` fails, so that callers
 * never mistake a Git error for an empty stash list.
 */
export async function gitStashList(gitRoot: string): Promise<StashEntry[] | null> {
	let output: string;
	try {
		output = await execGit(['stash', 'list', '--format=%gd%x00%H%x00%gs'], gitRoot);
	} catch {
		return null;
	}
	const entries: StashEntry[] = [];
	for (const line of output.split('\n')) {
		const parts = line.split('\0');
		if (parts.length === 3) {
			entries.push({ ref: parts[0], commit: parts[1], message: parts[2] });
		}
	}
	return entries;
}

/**
 * Tell whether a stash list entry is the stash of a stash record, as git-cl
 * does: by `stash_commit` if the record has one, else by the full
 * `stash_message`, else by the prefix `git-cl-stash:<name>:`. The message
 * alone is not unique: worktrees share the stash list, so a changelist of
 * the same name stashed in another worktree can have the same message.
 */
export function stashEntryMatches(entry: StashEntry, record: StashIdentity, name: string): boolean {
	if (typeof record.stash_commit === 'string' && record.stash_commit) {
		return entry.commit === record.stash_commit;
	}
	if (typeof record.stash_message === 'string' && record.stash_message) {
		// "On <branch>: <message>", or just the message if stored with git stash store -m
		return entry.message === record.stash_message || entry.message.endsWith(': ' + record.stash_message);
	}
	return entry.message.includes(`git-cl-stash:${name}:`);
}

/** Find a stash record's entry in the stash list (its current reference and commit). */
export async function findStashEntry(record: StashIdentity, name: string, gitRoot: string): Promise<StashEntry | undefined> {
	const entries = await gitStashList(gitRoot) ?? [];
	return entries.find(e => stashEntryMatches(e, record, name));
}

/**
 * Like findStashEntry, but for a record without `stash_commit` that matches
 * several stashes, all of them, newest first: a changelist of the same name
 * may have been stashed in another worktree (even with the same message),
 * and taking the newest could apply and drop that one.
 */
export async function findStashEntryUnambiguous(record: StashIdentity, name: string, gitRoot: string): Promise<StashEntry | { ambiguous: StashEntry[] } | undefined> {
	const entries = (await gitStashList(gitRoot) ?? []).filter(e => stashEntryMatches(e, record, name));
	const byCommit = typeof record.stash_commit === 'string' && record.stash_commit;
	return !byCommit && new Set(entries.map(e => e.commit)).size > 1 ? { ambiguous: entries } : entries[0];
}

/**
 * Names of stash records whose Git stash no longer exists, for example
 * because it was popped or dropped with plain git. Empty if the stash list
 * cannot be read, so that a Git error never makes records look orphaned.
 */
export async function findOrphanedStashes(records: Readonly<Record<string, StashIdentity>>, gitRoot: string): Promise<string[]> {
	const names = Object.keys(records);
	if (names.length === 0) {
		return [];
	}
	const entries = await gitStashList(gitRoot);
	if (entries === null) {
		return [];
	}
	return names.filter(name => !entries.some(e => stashEntryMatches(e, records[name], name))).sort();
}

async function revParse(spec: string, gitRoot: string): Promise<string | undefined> {
	try {
		return (await execGit(['rev-parse', '--verify', '--quiet', spec], gitRoot)).trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Returns a stash commit that holds only the changes of the given files.
 *
 * `git stash push -- <paths>` records the whole index: files outside
 * <paths> that were staged at the time are in the stash too, and applying
 * it would bring their staged changes back, for example restore a file
 * deleted since. This builds a copy of the stash whose trees equal its base
 * commit except for the given files, with the same parents (so untracked
 * files in <stash>^3 come along). The copy is not added to the stash list.
 * Port of git-cl's clutil_stash_for_files().
 *
 * @returns the commit to apply; stashRef itself if it holds nothing else
 */
export async function stashCommitForFiles(stashRef: string, files: readonly string[], gitRoot: string): Promise<string> {
	const base = await revParse(`${stashRef}^1`, gitRoot);
	const indexCommit = await revParse(`${stashRef}^2`, gitRoot);
	if (!base || !indexCommit) {
		return stashRef;
	}
	const untrackedCommit = await revParse(`${stashRef}^3`, gitRoot);

	const listTree = async (commit: string) => {
		const listing = await execGit(['ls-tree', '-r', '-z', commit, '--', ...literalPathspecs(files)], gitRoot);
		// Each entry is "<mode> <type> <hash>\t<path>"
		return listing.split('\0').filter(Boolean).map(e => {
			const tab = e.indexOf('\t');
			const [mode, , hash] = e.substring(0, tab).split(' ');
			return { mode, hash, path: e.substring(tab + 1) };
		});
	};
	// Listed before the temporary index exists, which the finally below removes
	const basePaths = (await listTree(base)).map(e => e.path);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-index-'));
	const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, 'index') };

	const treeWithFiles = async (commit: string): Promise<string> => {
		// Start from the base commit and take only the given files from `commit`
		await execGit(['read-tree', base], gitRoot, { env });
		const entries = await listTree(commit);
		const present = new Set(entries.map(e => e.path));
		// Removed: listed paths, and (for a listed directory) base files under it, missing from `commit`
		const absent = [...new Set([...files, ...basePaths])].filter(f => !present.has(f));
		if (absent.length > 0) {
			await execGit(['update-index', '--force-remove', '-z', '--stdin'], gitRoot, {
				env, input: absent.map(f => f + '\0').join(''),
			});
		}
		if (entries.length > 0) {
			await execGit(['update-index', '-z', '--index-info'], gitRoot, {
				env, input: entries.map(e => `${e.mode} ${e.hash}\t${e.path}\0`).join(''),
			});
		}
		return (await execGit(['write-tree'], gitRoot, { env })).trim();
	};

	// The untracked files (a root commit): only those of the given files
	const untrackedTree = async (): Promise<string | undefined> => {
		const entries = await listTree(untrackedCommit!);
		if (entries.length === 0) {
			return undefined;
		}
		await execGit(['read-tree', '--empty'], gitRoot, { env });
		await execGit(['update-index', '-z', '--index-info'], gitRoot, {
			env, input: entries.map(e => `${e.mode} ${e.hash}\t${e.path}\0`).join(''),
		});
		return (await execGit(['write-tree'], gitRoot, { env })).trim();
	};

	let indexTree: string;
	let workTree: string;
	let filteredUntracked: string | undefined;
	try {
		indexTree = await treeWithFiles(indexCommit);
		workTree = await treeWithFiles(stashRef);
		filteredUntracked = untrackedCommit ? await untrackedTree() : undefined;
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
	const untrackedUnchanged = !untrackedCommit
		|| filteredUntracked === await revParse(`${untrackedCommit}^{tree}`, gitRoot);

	if (indexTree === await revParse(`${indexCommit}^{tree}`, gitRoot)
		&& workTree === await revParse(`${stashRef}^{tree}`, gitRoot)
		&& untrackedUnchanged) {
		return stashRef;
	}

	// commit-tree needs an identity; git stash has a fallback, so stashing
	// works without one and filtering must too
	let identityEnv: NodeJS.ProcessEnv | undefined;
	try {
		await execGit(['var', 'GIT_COMMITTER_IDENT'], gitRoot);
	} catch {
		identityEnv = {
			...process.env,
			GIT_AUTHOR_NAME: 'git stash', GIT_AUTHOR_EMAIL: 'git@stash',
			GIT_COMMITTER_NAME: 'git stash', GIT_COMMITTER_EMAIL: 'git@stash',
		};
	}
	const commitTree = async (tree: string, parents: string[], message: string): Promise<string> =>
		(await execGit(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', message], gitRoot, { env: identityEnv })).trim();

	const newIndex = await commitTree(indexTree, [base], 'git-cl: index of changelist');
	const newUntracked = untrackedUnchanged ? untrackedCommit
		: filteredUntracked && await commitTree(filteredUntracked, [], 'git-cl: untracked files of changelist');
	const parents = [base, newIndex, ...(newUntracked ? [newUntracked] : [])];
	return commitTree(workTree, parents, 'git-cl: changes of changelist');
}

/**
 * Restore the staged part of stashed files after `git stash apply`, which
 * leaves changes unstaged. `--index` cannot be used: a path-limited stash
 * records the whole index, so it fails when other files are staged as new.
 * Port of git-cl's clutil_restore_index_from_stash():
 *
 * - Files whose index differed from HEAD when stashed get their index entry
 *   back from <stash>^2, if unchanged between <stash>^1 and HEAD. Otherwise
 *   the staged content belongs to another base, and the file stays unstaged.
 * - Files that were untracked when stashed are unstaged again (git-cl adds
 *   them to the index to stash them).
 * - Files in `alreadyStaged` had staged changes before the stash was applied
 *   (a forced unstash); their index is left as it is, so those are not lost.
 *
 * @returns files whose staged changes could not be restored and are now unstaged
 */
export async function restoreIndexFromStash(
	stashRef: string,
	files: readonly string[],
	untrackedFiles: readonly string[],
	gitRoot: string,
	alreadyStaged: ReadonlySet<string> = new Set(),
): Promise<string[]> {
	const untracked = new Set(untrackedFiles);
	const staged = await execGit(
		['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', `${stashRef}^1`, `${stashRef}^2`, '--', ...literalPathspecs(files)],
		gitRoot,
	);
	const stagedFiles = staged.split('\0').filter(f => f && !untracked.has(f));

	const toRestore: string[] = [];
	const notRestored: string[] = [];
	const candidates = stagedFiles.filter(f => !alreadyStaged.has(f));
	// Mode and hash of each path in a commit, so a changed executable bit counts as a change
	const treeEntries = async (rev: string): Promise<Map<string, string>> => {
		const map = new Map<string, string>();
		if (candidates.length === 0) {
			return map;
		}
		try {
			for (const entry of await execGitList(['ls-tree', '-z', rev, '--', ...literalPathspecs(candidates)], gitRoot)) {
				const tab = entry.indexOf('\t');
				map.set(entry.substring(tab + 1), entry.substring(0, tab));
			}
		} catch { /* no such commit (no HEAD yet): no entries */ }
		return map;
	};
	const [before, now] = await Promise.all([treeEntries(`${stashRef}^1`), treeEntries('HEAD')]);
	for (const file of stagedFiles) {
		(!alreadyStaged.has(file) && before.get(file) === now.get(file) ? toRestore : notRestored).push(file);
	}
	if (toRestore.length > 0) {
		await execGit(['reset', '--quiet', `${stashRef}^2`, '--', ...literalPathspecs(toRestore)], gitRoot);
	}

	// An untracked directory stands for the files under it that the stash added
	const expanded: string[] = [];
	for (const f of untrackedFiles) {
		if (!f.endsWith('/') && !realDirChecker(gitRoot)(f)) {
			expanded.push(f);
			continue;
		}
		const list = (commit: string) => execGitList(['ls-tree', '-r', '-z', '--name-only', commit, '--', ...literalPathspecs([f])], gitRoot);
		const inBase = new Set(await list(`${stashRef}^1`));
		const added = [...await list(`${stashRef}^2`),
			...(await revParse(`${stashRef}^3`, gitRoot) !== undefined ? await list(`${stashRef}^3`) : [])];
		expanded.push(...new Set(added.filter(p => !inBase.has(p))));
	}
	const stillStaged = expanded.filter(f => {
		if (alreadyStaged.has(f)) {
			return false; // staged by the user before a forced unstash
		}
		try {
			fs.lstatSync(path.join(gitRoot, f));
			return true;
		} catch {
			return false;
		}
	});
	// Only entries in the index: a reset of a path that is not (an untracked
	// file restored where a directory was) would also undo the staged
	// deletions under it
	const inIndex = stillStaged.length === 0 ? new Set<string>()
		: new Set(await execGitList(['ls-files', '-z', '--', ...literalPathspecs(stillStaged)], gitRoot));
	const toUnstage = stillStaged.filter(f => inIndex.has(f));
	if (toUnstage.length > 0) {
		await execGit(['reset', '--quiet', '--', ...literalPathspecs(toUnstage)], gitRoot);
	}
	return notRestored;
}

/**
 * Paths a stash changes outside the given files (and directories), in the
 * work tree, the index or untracked, whose changes would be lost with it.
 *
 * A stash of some paths also records the rest of the index, which Git left
 * in place: another changelist's staged file is then not only in the stash.
 * Such a path is not counted while the index still holds what the stash does.
 */
async function stashPathsOutside(stashCommit: string, files: readonly string[], gitRoot: string): Promise<string[]> {
	const names = (args: string[]) => execGitList(args, gitRoot);
	const { paths, untracked } = await stashChangedPaths(stashCommit, gitRoot);
	const inFiles = (p: string) => files.some(f => p === f || p.startsWith(f.endsWith('/') ? f : f + '/'));
	const outside = [...paths].filter(p => !inFiles(p));
	const tracked = outside.filter(p => !untracked.has(p));
	if (tracked.length === 0) {
		return outside;
	}
	const spec = ['--', ...literalPathspecs(tracked)];
	// "<mode> <hash>" per path; a deleted path has no entry
	const entries = async (args: string[], fields: (parts: string[]) => string | undefined) => {
		const map = new Map<string, string>();
		for (const line of await names([...args, ...spec])) {
			const tab = line.indexOf('\t');
			const entry = fields(line.substring(0, tab).split(' '));
			if (entry !== undefined) {
				map.set(line.substring(tab + 1), entry);
			}
		}
		return map;
	};
	// ls-tree: "<mode> <type> <hash>\t<path>"; ls-files -s: "<mode> <hash> <stage>\t<path>"
	const fromTree = ([mode, , hash]: string[]) => `${mode} ${hash}`;
	const [workTree, staged, index] = await Promise.all([
		entries(['ls-tree', '-r', '-z', stashCommit], fromTree),
		entries(['ls-tree', '-r', '-z', `${stashCommit}^2`], fromTree),
		entries(['ls-files', '-s', '-z'], ([mode, hash, stage]) => stage === '0' ? `${mode} ${hash}` : undefined),
	]);
	return outside.filter(p => untracked.has(p)
		|| workTree.get(p) !== staged.get(p)
		|| staged.get(p) !== index.get(p));
}

/** Whether a stash changes any of the given paths: in the work tree, the index or as untracked files. */
async function stashTouchesFiles(stashCommit: string, files: readonly string[], gitRoot: string): Promise<boolean> {
	return (await stashChangedPaths(stashCommit, gitRoot, ['--', ...literalPathspecs(files)])).paths.size > 0;
}

/**
 * Paths a stash changes (in the work tree, the index or as untracked files),
 * limited to a pathspec if one is given; `untracked` holds the last kind.
 */
async function stashChangedPaths(stashCommit: string, gitRoot: string, spec: readonly string[] = []): Promise<{ paths: Set<string>; untracked: Set<string> }> {
	const names = (args: string[]) => execGitList([...args, ...spec], gitRoot);
	const diff = (to: string) => names(['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', `${stashCommit}^1`, to]);
	const [inWorkTree, inIndex, untrackedList] = await Promise.all([
		diff(stashCommit),
		diff(`${stashCommit}^2`),
		revParse(`${stashCommit}^3`, gitRoot).then(c => c !== undefined ? names(['ls-tree', '-r', '-z', '--name-only', `${stashCommit}^3`]) : []),
	]);
	const untracked = new Set(untrackedList);
	return { paths: new Set([...inWorkTree, ...inIndex, ...untracked]), untracked };
}

/**
 * Drop the stash with the given commit, if it is still in the stash list.
 * Returns false if it is not there or cannot be dropped.
 *
 * Git drops only by position (stash@{n}), which another worktree can shift
 * between the lookup and the drop. So the commit Git reports as dropped is
 * checked, and a different stash is stored back (at the top of the list).
 */
export async function dropStashCommit(stashCommit: string, gitRoot: string): Promise<boolean> {
	let output: string;
	let listed: StashEntry[] | null;
	try {
		listed = await gitStashList(gitRoot);
		const entry = listed?.find(e => e.commit === stashCommit);
		if (!entry) {
			return false;
		}
		output = await execGit(['stash', 'drop', entry.ref], gitRoot);
	} catch {
		return false;
	}
	// "Dropped stash@{n} (<hash>)", also when the message is translated
	const dropped = /\(([0-9a-f]{40,64})\)\s*$/.exec(output.trim())?.[1];
	if (dropped === stashCommit) {
		return true;
	}
	if (dropped) {
		try {
			// Its reflog message if it was listed (lookups by message use that), else the commit's subject
			const subject = listed?.find(e => e.commit === dropped)?.message
				?? (await execGit(['show', '-s', '--format=%s', dropped], gitRoot)).trim();
			await execGit(['stash', 'store', '--quiet', '-m', subject, dropped], gitRoot);
		} catch (e: unknown) {
			throw new Error(
				`Another stash (${dropped}) was dropped instead, as the stash list changed meanwhile, and could not be stored back (${e instanceof Error ? e.message : String(e)}). Restore it with: git stash store ${dropped}`
			);
		}
	}
	return false;
}

async function hasUnmergedEntries(gitRoot: string): Promise<boolean> {
	try {
		return (await execGit(['ls-files', '--unmerged', '-z'], gitRoot)).length > 0;
	} catch {
		return false;
	}
}

/** Result of applying a stashed changelist */
export type ApplyStashResult =
	| {
		outcome: 'applied';
		/** Files whose staged changes from the stash are now unstaged */
		notRestored: string[];
		indexRestoreFailed: boolean;
		/** The stash could not be limited to the changelist's files and was applied whole */
		unfiltered: boolean;
		/** Files outside the changelist that the stash also changes (the stash is kept) */
		otherFiles: string[];
		/**
		 * The stash was not dropped: its staged version of some files was not
		 * restored and may hold the only copy of those edits.
		 */
		stashKept: boolean;
		dropFailed: boolean;
	}
	/**
	 * Applied with conflicts, or (with `partial`, Git's error) only in part:
	 * either way the work tree changed, and the stash is kept.
	 */
	| { outcome: 'conflict'; unfiltered: boolean; partial?: string }
	| { outcome: 'failed'; message: string };

/**
 * Restore a stashed changelist, including which changes were staged, as
 * `git cl unstash` does: apply only the changelist's files from the stash,
 * restore their index entries, then drop the stash.
 *
 * The stash is addressed by its commit hash throughout, since references
 * like stash@{1} shift when anyone (another worktree too) pushes or drops a
 * stash. It is dropped only if it is still in the stash list.
 *
 * On conflicts the changes are in the working tree with conflict markers
 * and the stash is kept; unstashing again would apply them twice, so the
 * caller should restore the changelist. On failure nothing changed.
 */
export async function applyStashedChangelist(
	stashCommit: string,
	files: readonly string[],
	untrackedFiles: readonly string[],
	gitRoot: string,
	{ drop = true }: { drop?: boolean } = {},
): Promise<ApplyStashResult> {
	// With no paths, the path-limited Git calls below would cover everything
	if (files.length === 0) {
		return { outcome: 'failed', message: 'The stash record lists no files.' };
	}
	// Only paths of the changelist are ever unstaged
	const inFiles = new Set(files);
	untrackedFiles = untrackedFiles.filter(f => inFiles.has(f));
	// A stash of other paths (e.g. another worktree's) would apply as nothing and then be dropped
	try {
		if (!await stashTouchesFiles(stashCommit, files, gitRoot)) {
			return { outcome: 'failed', message: 'The stash holds no changes to the changelist\'s files.' };
		}
	} catch (e: unknown) {
		return { outcome: 'failed', message: e instanceof Error ? e.message : String(e) };
	}
	let toApply: string;
	let unfiltered = false;
	try {
		toApply = await stashCommitForFiles(stashCommit, files, gitRoot);
	} catch {
		// As git-cl does: applying the stash as it is still restores the
		// changelist; only staged changes of other files may come back with it
		toApply = stashCommit;
		unfiltered = true;
	}

	// Git refuses to apply onto unmerged entries; say so rather than mistake them for new conflicts
	if (await hasUnmergedEntries(gitRoot)) {
		return { outcome: 'failed', message: 'The index has unresolved merge conflicts. Resolve them first.' };
	}

	// Files staged before applying (only possible when forced) keep their index entry
	let alreadyStaged = new Set<string>();
	try {
		alreadyStaged = new Set(await execGitList(['diff', '--cached', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', '--', ...literalPathspecs(files)], gitRoot));
	} catch {
		// No HEAD yet, or similar: nothing can be staged against it
	}

	// Git restores untracked files only where nothing is in the way, after it
	// has applied the tracked changes; check first, so a refusal changes nothing
	try {
		if (await revParse(`${toApply}^3`, gitRoot) !== undefined) {
			const untracked = await execGitList(['ls-tree', '-r', '-z', '--name-only', `${toApply}^3`], gitRoot);
			// Git applies the tracked part first: files it deletes are not in the way
			const deleted = new Set(await execGitList(['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none',
				'--diff-filter=D', `${toApply}^1`, toApply], gitRoot));
			// Git removes a directory only when deleting its last tracked file: an
			// empty directory (or one with other files) stays in the way
			const allFilesDeleted = (dir: string): boolean => {
				const entries = fs.readdirSync(path.join(gitRoot, dir), { withFileTypes: true });
				return entries.length > 0 && entries.every(entry => {
					const rel = `${dir}/${entry.name}`;
					return entry.isDirectory() ? allFilesDeleted(rel) : deleted.has(rel);
				});
			};
			const inTheWay = untracked.filter(f => {
				// The path itself, or a file where it needs a directory
				const parts = f.split('/');
				for (let i = 1; i <= parts.length; i++) {
					const prefix = parts.slice(0, i).join('/');
					let stat: fs.Stats;
					try {
						stat = fs.lstatSync(path.join(gitRoot, prefix));
					} catch {
						return false;
					}
					if (i === parts.length && stat.isDirectory()) {
						// A directory the stash's deletions empty is gone before untracked files return
						return !allFilesDeleted(prefix);
					}
					if (i === parts.length || !stat.isDirectory()) {
						return !deleted.has(prefix);
					}
				}
				return false;
			});
			if (inTheWay.length > 0) {
				return { outcome: 'failed', message: `These files are in the way of the stashed untracked files: ${inTheWay.join(', ')}. Move them away first.` };
			}
		}
	} catch { /* the apply itself will report it */ }

	const workTreeState = () => execGit(['status', '--porcelain', '-z', '--untracked-files=all'], gitRoot).catch(() => undefined);
	const before = await workTreeState();
	try {
		// stash.index=true would make this an apply --index; the index is restored below
		await execGit(['-c', 'stash.index=false', 'stash', 'apply', toApply], gitRoot);
	} catch (e: unknown) {
		// There were none before, so any unmerged entries now come from this apply
		if (await hasUnmergedEntries(gitRoot)) {
			return { outcome: 'conflict', unfiltered };
		}
		const message = e instanceof Error ? e.message : String(e);
		// Git applies tracked changes before it fails on an untracked file in the way
		const after = await workTreeState();
		if (before === undefined || after === undefined || before !== after) {
			return { outcome: 'conflict', unfiltered, partial: message };
		}
		return { outcome: 'failed', message };
	}

	let notRestored: string[] = [];
	let indexRestoreFailed = false;
	try {
		notRestored = await restoreIndexFromStash(stashCommit, files, untrackedFiles, gitRoot, alreadyStaged);
	} catch {
		indexRestoreFailed = true;
	}

	// Keep the stash if it holds changes that were not restored: the staged
	// version of a file (edits that were only staged and changed again in the
	// working tree), or changes to files outside the record
	let otherFiles: string[] = [];
	try {
		otherFiles = await stashPathsOutside(stashCommit, files, gitRoot);
	} catch {
		otherFiles = ['(could not be listed)'];
	}
	const stashKept = notRestored.length > 0 || indexRestoreFailed || otherFiles.length > 0;
	const dropFailed = drop && !stashKept && !await dropStashCommit(stashCommit, gitRoot);
	return { outcome: 'applied', notRestored, indexRestoreFailed, unfiltered, otherFiles, stashKept, dropFailed };
}

/**
 * Returns the current branch name, or null if in detached HEAD state.
 */
export async function getCurrentBranch(gitRoot: string): Promise<string | null> {
	try {
		const output = await execGit(['symbolic-ref', '--short', 'HEAD'], gitRoot);
		return output.trim() || null;
	} catch {
		// Detached HEAD state
		return null;
	}
}

/**
 * Creates and switches to a new branch.
 * If base is provided, the branch is created from that base ref.
 */
export async function gitCheckoutBranch(name: string, gitRoot: string, base?: string): Promise<void> {
	const args = ['checkout', '-b', name];
	if (base) {
		args.push(base);
	}
	await execGit(args, gitRoot);
}

/**
 * Checks if a local branch exists.
 */
export async function gitBranchExists(name: string, gitRoot: string): Promise<boolean> {
	try {
		await execGit(['rev-parse', '--verify', `refs/heads/${name}`], gitRoot);
		return true;
	} catch {
		return false;
	}
}

/**
 * Switches to an existing branch.
 */
export async function gitCheckoutExistingBranch(name: string, gitRoot: string): Promise<void> {
	await execGit(['checkout', name], gitRoot);
}
