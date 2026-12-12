import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { changelistLabel, collectFiles, diffTabs, readCommitMessageFile, uniqueNames } from './changelistSelection';

describe('uniqueNames', () => {
	it('drops repeated names and keeps the order, as git-cl does', () => {
		expect(uniqueNames(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
	});
});

describe('changelistLabel', () => {
	it('names one changelist', () => {
		expect(changelistLabel(['a'])).toBe('changelist "a"');
	});

	it('names several changelists', () => {
		expect(changelistLabel(['a', 'b'])).toBe('changelists "a", "b"');
	});
});

describe('collectFiles', () => {
	const changelists = { one: ['a.txt', 'b.txt'], two: ['c.txt', 'a.txt'], three: ['d.txt'] };

	it('takes the files of the named changelists, in their order', () => {
		expect(collectFiles(['two', 'one'], changelists, () => true)).toEqual(['c.txt', 'a.txt', 'b.txt']);
	});

	it('takes a file in two changelists once', () => {
		expect(collectFiles(['one', 'two'], changelists, () => true)).toEqual(['a.txt', 'b.txt', 'c.txt']);
	});

	it('leaves out the files the filter rejects', () => {
		expect(collectFiles(['one', 'three'], changelists, f => f !== 'b.txt')).toEqual(['a.txt', 'd.txt']);
	});

	it('ignores names that are not changelists', () => {
		expect(collectFiles(['missing', 'three'], changelists, () => true)).toEqual(['d.txt']);
	});
});

describe('readCommitMessageFile', () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-msg-'));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const write = (content: string | Buffer): string => {
		const file = path.join(dir, 'msg.txt');
		fs.writeFileSync(file, content);
		return file;
	};

	it('strips trailing whitespace from each line and trailing empty lines', () => {
		expect(readCommitMessageFile(write('Subject  \n\nBody line\t\n  indented\n\n\n'))).toBe('Subject\n\nBody line\n  indented');
	});

	it('keeps leading empty lines and leading spaces, as git-cl does', () => {
		expect(readCommitMessageFile(write('\n  Subject\n'))).toBe('\n  Subject');
	});

	it('reads Windows and old Mac line ends', () => {
		expect(readCommitMessageFile(write('Subject\r\n\r\nBody\rMore\r\n'))).toBe('Subject\n\nBody\nMore');
	});

	it('refuses a file with only whitespace', () => {
		expect(() => readCommitMessageFile(write(' \n\t\n'))).toThrow(/empty or contains only whitespace/);
	});

	it('refuses an empty file', () => {
		expect(() => readCommitMessageFile(write(''))).toThrow(/empty/);
	});

	it('refuses a file over 64 KiB', () => {
		expect(() => readCommitMessageFile(write('x'.repeat(64 * 1024 + 1)))).toThrow(/64 KiB/);
	});

	it('reads a file of exactly 64 KiB', () => {
		expect(readCommitMessageFile(write('x'.repeat(64 * 1024)))).toHaveLength(64 * 1024);
	});

	it.skipIf(process.platform === 'win32')('refuses a device, which has no size to check', () => {
		expect(() => readCommitMessageFile('/dev/zero')).toThrow(/not a file/);
	});

	it.skipIf(process.platform === 'win32')('refuses a named pipe without waiting for a writer', () => {
		const fifo = path.join(dir, 'fifo');
		execFileSync('mkfifo', [fifo]);
		expect(() => readCommitMessageFile(fifo)).toThrow(/not a file/);
	});

	it('refuses a file that is not UTF-8', () => {
		expect(() => readCommitMessageFile(write(Buffer.from([0x53, 0xff, 0x0a])))).toThrow(/UTF-8/);
	});

	it('refuses a directory', () => {
		expect(() => readCommitMessageFile(dir)).toThrow(/not a file/);
	});

	it('refuses a missing file', () => {
		expect(() => readCommitMessageFile(path.join(dir, 'missing'))).toThrow(/ENOENT/);
	});
});

describe('diffTabs', () => {
	const status = new Map([
		['modified.txt', ' M'],
		['staged.txt', 'M '],
		['both.txt', 'MM'],
		['added.txt', 'A '],
		['added-changed.txt', 'AM'],
		['added-deleted.txt', 'AD'],
		['deleted.txt', ' D'],
		['staged-deleted.txt', 'D '],
		['untracked.txt', '??'],
	]);
	const files = ['clean.txt', ...status.keys()];
	const summary = (mode: 'all' | 'staged' | 'both') =>
		diffTabs(files, status, mode).map(tab => `${tab.file}: ${tab.left ?? '-'} ${tab.right} (${tab.label})`);

	it('compares HEAD with the working tree by default', () => {
		expect(summary('all')).toEqual([
			'modified.txt: head workingTree (Working Tree)',
			'staged.txt: head workingTree (Working Tree)',
			'both.txt: head workingTree (Working Tree)',
			'added.txt: head workingTree (Working Tree)',
			'added-changed.txt: head workingTree (Working Tree)',
			'added-deleted.txt: - head (Deleted)',
			'deleted.txt: - head (Deleted)',
			'staged-deleted.txt: - head (Deleted)',
			'untracked.txt: - workingTree (Untracked)',
		]);
	});

	it('compares HEAD with the index for staged changes, as git diff --staged', () => {
		expect(summary('staged')).toEqual([
			'staged.txt: head index (Staged)',
			'both.txt: head index (Staged)',
			'added.txt: head index (Staged)',
			'added-changed.txt: head index (Staged)',
			'added-deleted.txt: head index (Staged)',
			'staged-deleted.txt: head empty (Staged)',
		]);
	});

	it('shows the unstaged changes first, then the staged ones, as git cl diff --both', () => {
		expect(summary('both')).toEqual([
			'modified.txt: index workingTree (Unstaged)',
			'both.txt: index workingTree (Unstaged)',
			'added-changed.txt: index workingTree (Unstaged)',
			'added-deleted.txt: index empty (Unstaged)',
			'deleted.txt: index empty (Unstaged)',
			'staged.txt: head index (Staged)',
			'both.txt: head index (Staged)',
			'added.txt: head index (Staged)',
			'added-changed.txt: head index (Staged)',
			'added-deleted.txt: head index (Staged)',
			'staged-deleted.txt: head empty (Staged)',
		]);
	});

	it('leaves out files without changes', () => {
		expect(diffTabs(['clean.txt'], status, 'all')).toEqual([]);
	});

	it('shows the staged deletion of a file git rm --cached left in the working tree', () => {
		const tabs = diffTabs(['kept.txt', 'untracked.txt'], new Map([['kept.txt', '??'], ['untracked.txt', '??']]), 'both', new Set(['kept.txt']));
		expect(tabs).toEqual([{ file: 'kept.txt', left: 'head', right: 'empty', label: 'Staged' }]);
	});

	it('leaves out unmerged files from staged and unstaged diffs', () => {
		const conflicts = new Map([['both.txt', 'UU'], ['added.txt', 'AA'], ['deleted.txt', 'DD']]);
		expect(diffTabs([...conflicts.keys()], conflicts, 'both')).toEqual([]);
	});
});
