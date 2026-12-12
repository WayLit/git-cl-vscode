import * as fs from 'fs';
import * as path from 'path';
import { getGitStatus, getIndexPaths, getSubmodulePaths, gitIgnoresCase } from './gitUtils';
import type { ChangelistData } from './changelistStore';

/**
 * The checks `git cl add` (cl_add) makes before it stores a path:
 * changelists contain files only, so directories and submodules are
 * refused, and with core.ignorecase a path is stored in the spelling Git
 * knows. The other paths of the same request are still added.
 */

/** Up to this many changed files under a directory are listed; beyond that only their number (MAX_DIRECTORY_HINT_FILES). */
const MAX_DIRECTORY_HINT_FILES = 10;

/** A trailing separator; a backslash only counts where it is one (Windows) */
const TRAILING_SEP = path.sep === '/' ? /\/$/ : /[\\/]$/;
const TRAILING_SEPS = path.sep === '/' ? /\/+$/ : /[\\/]+$/;

/** Characters git-cl refuses in a path it adds (clutil_sanitize_path). */
const DANGEROUS_CHARS = /[;|&`$\n\r\0]/;

export interface RefusedPath {
	/** The path as given */
	path: string;
	/** Short reason, for the notification: "a directory", "inside the submodule x" */
	reason: string;
	/** Full explanation for the output channel, one line each */
	details: string[];
}

export interface PathsToAdd {
	/** Paths to store, in git-cl's spelling, relative to the repository root */
	files: string[];
	refused: RefusedPath[];
}

/** What the checks need to know about the repository. */
export interface AddCheckContext {
	gitRoot: string;
	/** Status including untracked files one by one (getGitStatus) */
	status: ReadonlyMap<string, string>;
	/** Submodule paths (getSubmodulePaths) */
	submodules: readonly string[];
	/** Spellings Git knows, when core.ignorecase is true; null otherwise */
	known: readonly string[] | null;
	/** Entries already in a changelist: moving one is not adding a new path, so they are not checked */
	stored?: ReadonlySet<string>;
}

/**
 * Python's str.casefold, as far as JavaScript has it: lower case, plus the
 * few letters whose folding differs from it (sharp s, final sigma, micro sign, long s). Not toUpperCase first:
 * that would join the dotless i with I, which casefold keeps apart.
 */
function fold(s: string): string {
	return s.toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ').replace(/µ/g, 'μ').replace(/ſ/g, 's');
}

/**
 * Port of clutil_match_case: the spelling Git and the file system use for a
 * path typed in another case. A known spelling wins; otherwise each
 * component is matched against the directory listing. No single match
 * leaves the path as given.
 */
export function matchCase(relPath: string, known: readonly string[], gitRoot: string): string {
	return caseMatcher(known, gitRoot)(relPath);
}

/** matchCase for many paths: the known spellings are indexed once. */
export function caseMatcher(known: readonly string[], gitRoot: string): (relPath: string) => string {
	const exact = new Set(known);
	const byFolded = new Map<string, Set<string>>();
	for (const k of exact) {
		const key = fold(k);
		const set = byFolded.get(key);
		if (set) {
			set.add(k);
		} else {
			byFolded.set(key, new Set([k]));
		}
	}
	return (relPath: string): string => {
		if (exact.has(relPath)) {
			return relPath;
		}
		const matches = byFolded.get(fold(relPath));
		if (matches && matches.size === 1) {
			return [...matches][0];
		}
		if (matches) {
			return relPath;
		}
		return matchByListing(relPath, gitRoot);
	};
}

function matchByListing(relPath: string, gitRoot: string): string {
	let current = gitRoot;
	const parts: string[] = [];
	for (let part of relPath.split('/')) {
		let names: string[];
		try {
			names = fs.readdirSync(current);
		} catch {
			return relPath;
		}
		if (!names.includes(part)) {
			const candidates = names.filter(n => fold(n) === fold(part));
			if (candidates.length !== 1) {
				return relPath;
			}
			part = candidates[0];
		}
		parts.push(part);
		current = path.join(current, part);
	}
	return parts.join('/');
}

/** Like realpath, but a missing tail stays as it is (Python's non-strict resolve). */
function resolveLoose(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		const parent = path.dirname(p);
		return parent === p ? p : path.join(resolveLoose(parent), path.basename(p));
	}
}

/**
 * Port of clutil_resolve_file: an absolute path whose directories are
 * resolved but whose last component is kept, so a symlink is a file of its own.
 */
function resolveFile(p: string): string {
	const abs = path.resolve(p);
	const name = path.basename(abs);
	if (name === '' || name === '.' || name === '..') {
		return resolveLoose(abs);
	}
	return path.join(resolveLoose(path.dirname(abs)), name);
}

/** A path as one shell word, like shlex.quote. */
function shellQuote(p: string): string {
	return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'"'"'`)}'`;
}

/** Port of clutil_is_real_dir: a directory, not a symlink to one. */
function isRealDir(abs: string): boolean {
	try {
		return fs.lstatSync(abs).isDirectory();
	} catch {
		return false;
	}
}

function isSymlinkToDir(abs: string): boolean {
	try {
		return fs.lstatSync(abs).isSymbolicLink() && fs.statSync(abs).isDirectory();
	} catch {
		return false;
	}
}

/** Port of clutil_find_submodule: the submodule that is or contains a path. */
export function findSubmodule(relPath: string, submodules: readonly string[]): string | undefined {
	return submodules.find(s => relPath === s || relPath.startsWith(`${s}/`));
}

/** Port of clutil_directory_hint: the changed files under a directory. */
export function directoryHint(dirPath: string, status: ReadonlyMap<string, string>): string[] {
	let prefix = `${dirPath.replace(/\/+$/, '')}/`;
	if (dirPath === '' || dirPath === '.') {
		prefix = '';
	}
	const changed = [...status.keys()].filter(p => p.startsWith(prefix)).sort();
	if (changed.length === 0) {
		return [`No changed files under '${dirPath}'.`];
	}
	if (changed.length > MAX_DIRECTORY_HINT_FILES) {
		return [`${changed.length} changed files under '${dirPath}'. Add the files you want by name.`];
	}
	return [
		`Changed files under '${dirPath}':`,
		...changed.map(p => `  [${status.get(p)}] ${p}`),
	];
}

/**
 * Check paths the way cl_add does, in the same order: resolve the path,
 * match its case, then refuse submodules, directories and a trailing slash
 * on a symlink to a directory. `inputs` are relative to the repository root.
 */
export function checkPathsToAdd(inputs: readonly string[], ctx: AddCheckContext): PathsToAdd {
	const files: string[] = [];
	const refused: RefusedPath[] = [];
	// git-cl works on the resolved root, so a path through a symlink is stored under its real name
	const root = resolveLoose(ctx.gitRoot);
	const match = ctx.known ? caseMatcher(ctx.known, root) : undefined;

	for (const input of inputs) {
		if (ctx.stored?.has(input)) {
			files.push(input);
			continue;
		}
		const invalid = (): void => {
			refused.push({
				path: input,
				reason: 'an invalid or unsafe path',
				details: [`Skipping invalid or unsafe path: '${input}'`],
			});
		};

		if (path.isAbsolute(input) || input.includes('\0')) {
			invalid();
			continue;
		}
		// A path exactly as Git reports it is kept: resolving it through the
		// work tree would turn a deleted file under a directory that was
		// replaced by a symlink into another file
		const exact = ctx.status.has(input) && path.posix.normalize(input) === input && !input.startsWith('/') && !input.startsWith('../');
		let sanitized: string;
		if (exact) {
			sanitized = input;
		} else {
			const rel = path.relative(root, resolveFile(path.join(root, input === '' ? '.' : input)));
			if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
				invalid();
				continue;
			}
			sanitized = rel === '' ? '.' : rel.split(path.sep).join('/');
		}
		if (DANGEROUS_CHARS.test(sanitized)) {
			invalid();
			continue;
		}
		if (match) {
			sanitized = match(sanitized);
		}
		const abs = exact && sanitized === input ? path.join(root, sanitized) : resolveFile(path.join(root, sanitized));

		const submodule = findSubmodule(sanitized, ctx.submodules);
		if (submodule) {
			refused.push(sanitized === submodule
				? {
					path: input,
					reason: 'a submodule',
					details: [
						`'${input}' is a submodule. Changelists contain files only.`,
						`To group files inside it, use git-cl in the submodule's own repository (${submodule}).`,
						`To record its new commit, stage it with Git: git add -- ${shellQuote(submodule)}`,
					],
				}
				: {
					path: input,
					reason: `inside the submodule ${submodule}`,
					details: [
						`'${input}' is inside the submodule '${submodule}', which is a separate repository.`,
						`Use git-cl in ${submodule} to group its files.`,
					],
				});
			continue;
		}
		if (isRealDir(abs)) {
			refused.push({
				path: input,
				reason: 'a directory',
				details: [`'${input}' is a directory. Changelists contain files only.`, ...directoryHint(sanitized, ctx.status)],
			});
			continue;
		}
		// A trailing slash on a symlink to a directory means its contents, not the symlink
		if (TRAILING_SEP.test(input) && isSymlinkToDir(abs)) {
			const details = [
				`'${input}' is a symlink to a directory. Changelists contain files only.`,
				`To add the symlink itself, use '${input.replace(TRAILING_SEPS, '')}'.`,
			];
			let target: string | undefined;
			try {
				const rel2 = path.relative(root, fs.realpathSync(abs));
				if (rel2 !== '..' && !rel2.startsWith(`..${path.sep}`) && !path.isAbsolute(rel2)) {
					target = rel2 === '' ? '.' : rel2.split(path.sep).join('/');
				}
			} catch {
				// a dangling link is not a directory, so this is not reached
			}
			details.push(...(target === undefined ? ['Its target is outside the repository.'] : directoryHint(target, ctx.status)));
			refused.push({ path: input, reason: 'a symlink to a directory', details });
			continue;
		}
		files.push(sanitized);
	}
	return { files, refused };
}

/** What Git says about the repository, read before the changelists are loaded. */
export interface RepoFacts {
	gitRoot: string;
	status: ReadonlyMap<string, string>;
	submodules: readonly string[];
	/** Index paths when core.ignorecase is true; null otherwise */
	indexPaths: readonly string[] | null;
}

/**
 * Ask Git first and load the changelists afterwards (see pathsToAdd), so that
 * a change by git-cl during the Git calls is not overwritten when saving.
 */
export async function readRepoFacts(gitRoot: string): Promise<RepoFacts> {
	const status = await getGitStatus(gitRoot);
	const submodules = await getSubmodulePaths(gitRoot);
	const indexPaths = await gitIgnoresCase(gitRoot) ? await getIndexPaths(gitRoot) : null;
	return { gitRoot, status, submodules, indexPaths };
}

/**
 * Check paths against facts from readRepoFacts. `changelists` are the freshly
 * loaded entries, whose spelling also counts as known; `keepStored` accepts
 * the entries that are already stored as they are (drag and drop moves them).
 */
export function pathsToAdd(
	facts: RepoFacts,
	inputs: readonly string[],
	changelists: Readonly<ChangelistData>,
	keepStored = false,
): PathsToAdd {
	const stored = Object.values(changelists).flat();
	const known = facts.indexPaths ? [...facts.indexPaths, ...facts.status.keys(), ...stored] : null;
	return checkPathsToAdd(inputs, {
		gitRoot: facts.gitRoot,
		status: facts.status,
		submodules: facts.submodules,
		known,
		stored: keepStored ? new Set(stored) : undefined,
	});
}

/** One line for a notification, and the full text for the output channel. */
export function describeRefusals(refused: readonly RefusedPath[]): { summary: string; log: string[] } {
	const list = refused.map(r => `${r.path || '.'} (${r.reason})`).join(', ');
	return {
		summary: `git-cl: Not added: ${list}. See the git-cl output for details.`,
		log: refused.flatMap(r => r.details.map((line, i) => `git-cl: ${i === 0 ? 'Not added: ' : '  '}${line}`)),
	};
}
