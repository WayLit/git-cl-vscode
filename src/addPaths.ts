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
}

/** Python's str.casefold, close enough for file names. */
function fold(s: string): string {
	return s.toUpperCase().toLowerCase();
}

/**
 * Port of clutil_match_case: the spelling Git and the file system use for a
 * path typed in another case. A known spelling wins; otherwise each
 * component is matched against the directory listing. No single match
 * leaves the path as given.
 */
export function matchCase(relPath: string, known: readonly string[], gitRoot: string): string {
	if (known.includes(relPath)) {
		return relPath;
	}
	const folded = fold(relPath);
	const matches = [...new Set(known.filter(k => fold(k) === folded))].sort();
	if (matches.length === 1) {
		return matches[0];
	}
	if (matches.length > 0) {
		return relPath;
	}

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

	for (const input of inputs) {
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
		const abs0 = resolveFile(path.join(root, input === '' ? '.' : input));
		const rel = path.relative(root, abs0);
		if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			invalid();
			continue;
		}
		let sanitized = rel === '' ? '.' : rel.split(path.sep).join('/');
		if (DANGEROUS_CHARS.test(sanitized)) {
			invalid();
			continue;
		}
		if (ctx.known) {
			sanitized = matchCase(sanitized, ctx.known, root);
		}
		const abs = resolveFile(path.join(root, sanitized));

		const submodule = findSubmodule(sanitized, ctx.submodules);
		if (submodule) {
			refused.push(sanitized === submodule
				? {
					path: input,
					reason: 'a submodule',
					details: [
						`'${input}' is a submodule. Changelists contain files only.`,
						`To group files inside it, use git-cl in the submodule's own repository (${submodule}).`,
						`To record its new commit, stage it with Git: git add ${submodule}`,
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
		if (/[\\/]$/.test(input) && input !== '' && isSymlinkToDir(abs)) {
			const details = [
				`'${input}' is a symlink to a directory. Changelists contain files only.`,
				`To add the symlink itself, use '${input.replace(/[\\/]+$/, '')}'.`,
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

/**
 * Gather what the checks need from the repository, then check the paths.
 * `changelists` are the stored entries, whose spelling also counts as known.
 */
export async function resolvePathsToAdd(
	gitRoot: string,
	inputs: readonly string[],
	changelists: Readonly<ChangelistData>,
): Promise<PathsToAdd> {
	const status = await getGitStatus(gitRoot);
	const submodules = await getSubmodulePaths(gitRoot);
	let known: string[] | null = null;
	if (await gitIgnoresCase(gitRoot)) {
		known = [...await getIndexPaths(gitRoot), ...status.keys(), ...Object.values(changelists).flat()];
	}
	return checkPathsToAdd(inputs, { gitRoot, status, submodules, known });
}

/** One line for a notification, and the full text for the output channel. */
export function describeRefusals(refused: readonly RefusedPath[]): { summary: string; log: string[] } {
	const list = refused.map(r => `${r.path || '.'} (${r.reason})`).join(', ');
	return {
		summary: `git-cl: Not added: ${list}. See the git-cl output for details.`,
		log: refused.flatMap(r => r.details.map((line, i) => `git-cl: ${i === 0 ? 'Not added: ' : '  '}${line}`)),
	};
}
