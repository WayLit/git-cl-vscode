import * as fs from 'fs';

/**
 * Helpers for commands that act on several changelists at once (stage,
 * unstage, commit, diff, delete), as git-cl 1.10's commands accept several
 * names. No VS Code here, so that the tests can reach them.
 */

/** Names without duplicates, in the order given (git-cl drops repeats). */
export function uniqueNames(names: readonly string[]): string[] {
	return [...new Set(names)];
}

/** "changelist "a"" or "changelists "a", "b"", for messages. */
export function changelistLabel(names: readonly string[]): string {
	const quoted = names.map(name => `"${name}"`).join(', ');
	return `changelist${names.length > 1 ? 's' : ''} ${quoted}`;
}

/**
 * The files of the named changelists that `include` accepts, each once, in
 * changelist order. As git-cl, a file in two of them counts for the first.
 */
export function collectFiles(
	names: readonly string[],
	changelists: Readonly<Record<string, readonly string[]>>,
	include: (file: string) => boolean,
): string[] {
	const files = new Set<string>();
	for (const name of names) {
		for (const file of changelists[name] ?? []) {
			if (include(file)) {
				files.add(file);
			}
		}
	}
	return [...files];
}

/** Largest commit message file git-cl reads (`git cl commit -F`). */
const MAX_MESSAGE_FILE = 64 * 1024;

/**
 * Read a commit message from a file, as `git cl commit -F` does: at most
 * 64 KiB of UTF-8, trailing whitespace stripped from each line and trailing
 * empty lines dropped. Throws with a message for the user if the file
 * cannot be read or holds no message.
 */
export function readCommitMessageFile(file: string): string {
	let content: string;
	let fd: number | undefined;
	try {
		// Non-blocking: opening a named pipe would otherwise wait for a writer
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		if (!fs.fstatSync(fd).isFile()) {
			throw new Error(`${file} is not a file`);
		}
		// One byte more than allowed, so that a larger file (even one that
		// grew since it was picked) is refused rather than cut short
		const buffer = Buffer.alloc(MAX_MESSAGE_FILE + 1);
		let size = 0;
		for (let read; size < buffer.length && (read = fs.readSync(fd, buffer, size, buffer.length - size, null)) > 0;) {
			size += read;
		}
		if (size > MAX_MESSAGE_FILE) {
			throw new Error('the file is larger than 64 KiB');
		}
		content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
	} catch (e: unknown) {
		if (e instanceof TypeError) {
			throw new Error('the file is not valid UTF-8');
		}
		throw e;
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
	// The line ends of Python's str.splitlines(), which git-cl uses
	const lines = content.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/).map(line => line.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === '') {
		lines.pop();
	}
	if (lines.length === 0) {
		throw new Error('the file is empty or contains only whitespace');
	}
	return lines.join('\n');
}

/** Which changes Diff shows: as `git cl diff`, `--staged` and `--both`. */
export type DiffMode = 'all' | 'staged' | 'both';

/** A version of a file: in HEAD, in the index, in the working tree, or none (deleted). */
export type FileVersion = 'head' | 'index' | 'workingTree' | 'empty';

/**
 * One editor tab of a changelist diff: `left` against `right`, or, without
 * `left`, `right` opened alone (an untracked file, or a deletion).
 */
export interface DiffTab {
	file: string;
	left?: FileVersion;
	right: FileVersion;
	/** What the tab shows, for its title: "Working Tree", "Staged", "Unstaged" */
	label: string;
}

/**
 * The tabs to open for the files of a changelist, from their two-letter
 * status (index, then working tree; `??` untracked):
 *
 * - `all`: HEAD against the working tree, staged and unstaged together. A
 *   deletion is opened as the version deleted, an untracked file as it is.
 * - `staged`: HEAD against the index, as `git cl diff --staged`.
 * - `both`: the index against the working tree (unstaged changes), then HEAD
 *   against the index (staged changes), as `git cl diff --both` shows them.
 *
 * In `staged` and `both`, a deletion is the version deleted against an empty
 * one. `stagedPaths` are the paths whose index differs from HEAD: a file
 * that `git rm --cached` took out of the index shows as untracked in the
 * status, but its deletion is staged. Files without changes of the kind
 * asked for are left out; so are unmerged ones, which the caller handles.
 */
export function diffTabs(
	files: readonly string[],
	status: ReadonlyMap<string, string>,
	mode: DiffMode,
	stagedPaths: ReadonlySet<string> = new Set(),
): DiffTab[] {
	const staged: DiffTab[] = [];
	const unstaged: DiffTab[] = [];
	const all: DiffTab[] = [];
	for (const file of files) {
		const code = status.get(file);
		if (code === undefined) {
			continue; // no changes
		}
		if (mode === 'all') {
			if (code === '??') {
				all.push({ file, right: 'workingTree', label: 'Untracked' });
			} else if (code[1] === 'D' || (code[0] === 'D' && code[1] === ' ')) {
				all.push({ file, right: 'head', label: 'Deleted' });
			} else {
				all.push({ file, left: 'head', right: 'workingTree', label: 'Working Tree' });
			}
			continue;
		}
		if (UNMERGED.has(code)) {
			continue;
		}
		if (code === '??') {
			// Untracked: nothing unstaged; staged only if the index lost it
			if (stagedPaths.has(file)) {
				staged.push({ file, left: 'head', right: 'empty', label: 'Staged' });
			}
			continue;
		}
		if (code[0] === 'D') {
			staged.push({ file, left: 'head', right: 'empty', label: 'Staged' });
		} else if (code[0] !== ' ') {
			staged.push({ file, left: 'head', right: 'index', label: 'Staged' });
		}
		if (code[1] === 'D') {
			unstaged.push({ file, left: 'index', right: 'empty', label: 'Unstaged' });
		} else if (code[1] !== ' ') {
			unstaged.push({ file, left: 'index', right: 'workingTree', label: 'Unstaged' });
		}
	}
	if (mode === 'all') {
		return all;
	}
	return mode === 'staged' ? staged : [...unstaged, ...staged];
}

/** Unmerged status codes, as git-status(1) lists them. */
const UNMERGED = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);
