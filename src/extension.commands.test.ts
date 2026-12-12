/**
 * Stage, unstage, commit, diff and delete on several changelists, with
 * stage/unstage --delete, commit --keep and -F, and diff --staged/--both:
 * the extension's command handlers run against real repositories, and where
 * git-cl 1.10 is installed, the same steps run through `git cl` in a twin
 * repository and both must end in the same state. The scenarios follow
 * git-cl's own tests (test_stage_unstage.py, test_commit.py, test_diff.py,
 * test_remove_delete.py).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('vscode', () => import('./test/vscodeMock'));

import * as mock from './test/vscodeMock';
import type { MockUri } from './test/vscodeMock';
import { activate } from './extension';

/** git-cl 1.10 or later, which these scenarios compare with */
const hasGitCl = (() => {
	const version = /^git-cl (\d+)\.(\d+)/.exec(spawnSync('git-cl', ['--version'], { encoding: 'utf-8' }).stdout ?? '');
	return version !== null && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 10));
})();

const gitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
	GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

function git(repo: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf-8' });
}

function gitCl(repo: string, ...args: string[]): { status: number | null; output: string } {
	const result = spawnSync('git-cl', args, { cwd: repo, env: gitEnv, encoding: 'utf-8' });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function write(repo: string, file: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
	fs.writeFileSync(path.join(repo, file), content);
}

/** What both tools must agree on: status, commits, files of the last commit, cl.json. */
function state(repo: string): { status: string; log: string; head: string; cl: unknown } {
	const clFile = path.join(repo, '.git', 'cl.json');
	return {
		status: git(repo, 'status', '--porcelain', '--untracked-files=all'),
		log: git(repo, 'log', '--format=%s'),
		head: git(repo, 'show', '--name-status', '--format=', 'HEAD'),
		cl: fs.existsSync(clFile) ? JSON.parse(fs.readFileSync(clFile, 'utf-8')) : {},
	};
}

const node = (name: string) => ({ type: 'changelist', name });

/** Run a command as from the tree's context menu, on these changelists selected. */
async function runOn(command: string, names: string[]): Promise<void> {
	await mock.handlers[command](node(names[0]), names.map(node));
}

let root: string;
let ext: string;
let cli: string;

/** Twin repositories, the extension activated in one of them. */
async function setup(prepare: (repo: string) => void): Promise<void> {
	for (const repo of [ext, cli]) {
		fs.mkdirSync(repo);
		git(repo, 'init', '--quiet', '--initial-branch=main');
		// The extension's own Git calls see the user's configuration: settle what a commit needs
		for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) {
			git(repo, 'config', key, value);
		}
		prepare(repo);
	}
	mock.workspaceState.root = ext;
	await activate({ subscriptions: [], workspaceState: { get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined } } as never);
	mock.resetAnswers();
}

/** Add files to a changelist in both repositories, through git-cl's file format. */
function addToChangelists(changelists: Record<string, string[]>): void {
	for (const repo of [ext, cli]) {
		fs.writeFileSync(path.join(repo, '.git', 'cl.json'), JSON.stringify(changelists, null, 2));
	}
}

/** Both repositories ended the same; returns that state. */
function expectSameState(): ReturnType<typeof state> {
	const extState = state(ext);
	if (hasGitCl) {
		expect(extState).toEqual(state(cli));
	}
	return extState;
}

function threeFiles(repo: string): void {
	for (const n of [1, 2, 3]) {
		write(repo, `file${n}.txt`, `original ${n}\n`);
	}
	git(repo, 'add', '.');
	git(repo, 'commit', '--quiet', '-m', 'Add files');
	for (const n of [1, 2, 3]) {
		write(repo, `file${n}.txt`, `modified ${n}\n`);
	}
	write(repo, 'untracked.txt', 'new\n');
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-commands-'));
	ext = path.join(root, 'ext');
	cli = path.join(root, 'cli');
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe('stage and unstage several changelists', () => {
	beforeEach(async () => {
		await setup(threeFiles);
		addToChangelists({ 'list-a': ['file1.txt', 'untracked.txt'], 'list-b': ['file2.txt'], other: ['file3.txt'] });
	});

	it('stages the tracked files of all of them and keeps them', async () => {
		await runOn('git-cl.stageChangelist', ['list-a', 'list-b']);
		gitCl(cli, 'stage', 'list-a', 'list-b');
		const after = expectSameState();
		expect(after.status).toContain('M  file1.txt');
		expect(after.status).toContain('M  file2.txt');
		expect(after.status).toContain(' M file3.txt');
		expect(after.cl).toHaveProperty('list-a');
	});

	it('stages and deletes them, as --delete', async () => {
		await runOn('git-cl.stageAndDeleteChangelist', ['list-a', 'list-b']);
		gitCl(cli, 'stage', 'list-a', 'list-b', '--delete');
		const after = expectSameState();
		expect(after.status).toContain('M  file1.txt');
		expect(after.cl).toEqual({ other: ['file3.txt'] });
	});

	it('unstages and deletes them, as --delete', async () => {
		for (const repo of [ext, cli]) {
			git(repo, 'add', 'file1.txt', 'file2.txt', 'file3.txt');
		}
		await runOn('git-cl.unstageAndDeleteChangelist', ['list-a', 'list-b']);
		gitCl(cli, 'unstage', 'list-a', 'list-b', '--delete');
		const after = expectSameState();
		expect(after.status).toContain(' M file1.txt');
		expect(after.status).toContain('M  file3.txt');
		expect(after.cl).toEqual({ other: ['file3.txt'] });
	});

	it('unstages a removal git rm --cached made, where git-cl leaves it staged', async () => {
		for (const repo of [ext, cli]) {
			git(repo, 'add', 'file1.txt');
			git(repo, 'rm', '--quiet', '--cached', 'file2.txt');
		}
		addToChangelists({ removed: ['file1.txt', 'file2.txt'] });
		await runOn('git-cl.unstageAndDeleteChangelist', ['removed']);
		const after = state(ext);
		expect(after.status).toBe(' M file1.txt\n M file2.txt\n M file3.txt\n?? untracked.txt\n');
		expect(after.cl).toEqual({});
		if (hasGitCl) {
			// A deliberate difference: git cl unstage misses the removal, its file being untracked in the status
			gitCl(cli, 'unstage', 'removed', '--delete');
			expect(state(cli).status).toContain('D  file2.txt');
		}
	});

	it('stages nothing if one of them does not exist', async () => {
		await runOn('git-cl.stageChangelist', ['list-a', 'no-such-list']);
		const result = gitCl(cli, 'stage', 'list-a', 'no-such-list');
		if (hasGitCl) {
			expect(result.output).toContain('Nothing staged');
		}
		const after = expectSameState();
		expect(after.status).toContain(' M file1.txt');
		expect(mock.log).toContain('error: git-cl: Changelist "no-such-list" not found. Nothing was staged.');
	});

	it('does not delete a changelist with nothing to stage', async () => {
		addToChangelists({ untracked: ['untracked.txt'] });
		await runOn('git-cl.stageAndDeleteChangelist', ['untracked']);
		gitCl(cli, 'stage', 'untracked', '--delete');
		expect(expectSameState().cl).toEqual({ untracked: ['untracked.txt'] });
		expect(mock.log[0]).toMatch(/No tracked files with changes to stage in changelist "untracked"\. Untracked files are left out until you add them to Git: untracked\.txt/);
	});

	it('counts a staged deletion as staged, and deletes the changelist with --delete', async () => {
		for (const repo of [ext, cli]) {
			git(repo, 'rm', '--quiet', '-f', 'file3.txt');
		}
		await runOn('git-cl.stageAndDeleteChangelist', ['other']);
		gitCl(cli, 'stage', 'other', '--delete');
		const after = expectSameState();
		expect(after.status).toContain('D  file3.txt');
		expect(after.cl).not.toHaveProperty('other');
	});

	it('takes the changelists picked in the Command Palette', async () => {
		mock.answers.picks = ['list-b', 'other'];
		await mock.handlers['git-cl.stageChangelist']();
		gitCl(cli, 'stage', 'list-b', 'other');
		const after = expectSameState();
		expect(after.status).toContain(' M file1.txt');
		expect(after.status).toContain('M  file3.txt');
	});

	it('acts on the clicked changelist alone when it is not among those selected', async () => {
		await mock.handlers['git-cl.stageChangelist'](node('other'), [node('list-a'), node('list-b')]);
		gitCl(cli, 'stage', 'other');
		expect(expectSameState().status).toContain(' M file1.txt');
	});
});

describe('commit several changelists', () => {
	beforeEach(async () => {
		await setup(threeFiles);
		addToChangelists({ cl1: ['file1.txt'], cl2: ['file2.txt', 'untracked.txt'], cl3: ['file3.txt'] });
	});

	it('commits them as one commit and deletes them', async () => {
		mock.answers.inputs = ['Consolidated'];
		await runOn('git-cl.commitChangelist', ['cl1', 'cl2']);
		gitCl(cli, 'commit', 'cl1', 'cl2', '-m', 'Consolidated');
		const after = expectSameState();
		expect(after.log).toBe('Consolidated\nAdd files\n');
		expect(after.head).toBe('M\tfile1.txt\nM\tfile2.txt\n');
		expect(after.cl).toEqual({ cl3: ['file3.txt'] });
		expect(mock.log).toContain('info: git-cl: Committed 2 file(s) from changelists "cl1", "cl2".');
	});

	it('keeps them with Commit and Keep, as --keep', async () => {
		mock.answers.inputs = ['Keep both'];
		await runOn('git-cl.commitAndKeepChangelist', ['cl1', 'cl3']);
		gitCl(cli, 'commit', 'cl1', 'cl3', '-m', 'Keep both', '--keep');
		const after = expectSameState();
		expect(after.head).toBe('M\tfile1.txt\nM\tfile3.txt\n');
		expect(after.cl).toEqual({ cl1: ['file1.txt'], cl2: ['file2.txt', 'untracked.txt'], cl3: ['file3.txt'] });
	});

	it('reads the message from a file, as -F', async () => {
		for (const repo of [ext, cli]) {
			fs.writeFileSync(path.join(repo, '..', `${path.basename(repo)}-msg.txt`), 'Message from file  \n\nBody\n\n');
		}
		mock.answers.openPath = path.join(root, 'ext-msg.txt');
		await runOn('git-cl.commitChangelistFromFile', ['cl1']);
		gitCl(cli, 'commit', 'cl1', '-F', path.join(root, 'cli-msg.txt'));
		expectSameState();
		expect(git(ext, 'log', '-1', '--format=%B')).toBe('Message from file\n\nBody\n\n');
		if (hasGitCl) {
			expect(git(cli, 'log', '-1', '--format=%B')).toBe('Message from file\n\nBody\n\n');
		}
	});

	it('keeps a changelist that changed while the message was asked for', async () => {
		mock.answers.inputs = ['Commit cl1'];
		mock.answers.whileInput = () => addToChangelists({ cl1: ['file1.txt', 'file3.txt'], cl2: ['file2.txt', 'untracked.txt'] });
		await runOn('git-cl.commitChangelist', ['cl1']);
		expect(state(ext).head).toBe('M\tfile1.txt\n');
		expect(state(ext).cl).toEqual({ cl1: ['file1.txt', 'file3.txt'], cl2: ['file2.txt', 'untracked.txt'] });
		expect(mock.log).toContain('warning: git-cl: Commit succeeded, but changelist "cl1" changed meanwhile, so it was kept. Check its files and delete it if you no longer need it.');
	});

	it('commits nothing if the message file is empty', async () => {
		fs.writeFileSync(path.join(root, 'empty.txt'), '  \n');
		mock.answers.openPath = path.join(root, 'empty.txt');
		await runOn('git-cl.commitChangelistFromFile', ['cl1']);
		gitCl(cli, 'commit', 'cl1', '-F', path.join(root, 'empty.txt'));
		expect(expectSameState().log).toBe('Add files\n');
		expect(mock.log[mock.log.length - 1]).toMatch(/^error: git-cl: Cannot read the commit message from .*: the file is empty or contains only whitespace\. Nothing was committed\.$/);
	});

	it('commits nothing if one of them does not exist', async () => {
		mock.answers.inputs = ['Should not happen'];
		await runOn('git-cl.commitChangelist', ['cl1', 'no-such-list']);
		gitCl(cli, 'commit', 'cl1', 'no-such-list', '-m', 'Should not happen');
		expect(expectSameState().log).toBe('Add files\n');
		expect(mock.log).toEqual(['error: git-cl: Changelist "no-such-list" not found. Nothing was committed.']);
	});

	it('leaves out untracked files and files without changes', async () => {
		for (const repo of [ext, cli]) {
			git(repo, 'checkout', '--quiet', '--', 'file3.txt');
		}
		addToChangelists({ mixed: ['file1.txt', 'file3.txt', 'untracked.txt'] });
		mock.answers.inputs = ['Mixed'];
		await runOn('git-cl.commitChangelist', ['mixed']);
		gitCl(cli, 'commit', 'mixed', '-m', 'Mixed');
		const after = expectSameState();
		expect(after.head).toBe('M\tfile1.txt\n');
		expect(after.status).toContain('?? untracked.txt');
	});
});

describe('delete several changelists', () => {
	it('deletes them, keeping the rest', async () => {
		await setup(threeFiles);
		addToChangelists({ x: ['file1.txt'], y: ['file2.txt'], z: ['file3.txt'] });
		mock.answers.warning = 'Delete';
		await runOn('git-cl.deleteChangelist', ['x', 'y']);
		gitCl(cli, 'delete', 'x', 'y');
		expect(expectSameState().cl).toEqual({ z: ['file3.txt'] });
		expect(mock.log[0]).toBe('warning: Delete 2 changelists ("x", "y")? 2 file(s) will be moved to Unassigned.');
	});

	it('deletes nothing when the dialog is dismissed', async () => {
		await setup(threeFiles);
		addToChangelists({ x: ['file1.txt'], y: ['file2.txt'] });
		await runOn('git-cl.deleteChangelist', ['x', 'y']);
		expect(state(ext).cl).toEqual({ x: ['file1.txt'], y: ['file2.txt'] });
	});
});

describe('diff staged and unstaged changes', () => {
	/** Files git cl diff shows, from its `diff --git a/<file>` lines. */
	const diffFiles = (output: string) => [...output.matchAll(/^diff --git a\/(\S+)/gm)].map(m => m[1]).sort();

	/** The tabs opened, as "unstaged <file>" or "staged <file>". */
	function tabs(): string[] {
		return mock.opened.map(({ command, args }) => {
			const [first, second] = args as MockUri[];
			const right = command === 'vscode.diff' ? second : first;
			const file = right.scheme === 'file' ? path.relative(ext, right.fsPath) : right.path.slice(1);
			const left = command === 'vscode.diff' ? first.scheme : undefined;
			const unstaged = left === 'git-cl-index';
			return `${unstaged ? 'unstaged' : 'staged'} ${file}`;
		});
	}

	beforeEach(async () => {
		await setup(repo => {
			for (const name of ['alpha', 'beta', 'delta', 'epsilon', 'zeta']) {
				write(repo, `${name}.txt`, `${name}\n`);
			}
			git(repo, 'add', '.');
			git(repo, 'commit', '--quiet', '-m', 'Add files');
			write(repo, 'alpha.txt', 'alpha changed\n'); // unstaged
			write(repo, 'beta.txt', 'beta staged\n');
			git(repo, 'add', 'beta.txt'); // staged
			fs.rmSync(path.join(repo, 'delta.txt')); // unstaged deletion
			git(repo, 'rm', '--quiet', 'epsilon.txt'); // staged deletion
			write(repo, 'zeta.txt', 'zeta staged\n');
			git(repo, 'add', 'zeta.txt');
			write(repo, 'zeta.txt', 'zeta staged and unstaged\n'); // both
			write(repo, 'new.txt', 'untracked\n');
		});
		addToChangelists({ one: ['alpha.txt', 'beta.txt', 'delta.txt', 'new.txt'], two: ['epsilon.txt', 'zeta.txt'] });
	});

	it('opens the staged changes, as --staged', async () => {
		await runOn('git-cl.diffChangelistStaged', ['one', 'two']);
		const expected = ['staged beta.txt', 'staged epsilon.txt', 'staged zeta.txt'];
		expect(tabs().sort()).toEqual(expected);
		if (hasGitCl) {
			expect(diffFiles(gitCl(cli, 'diff', 'one', 'two', '--staged').output)).toEqual(['beta.txt', 'epsilon.txt', 'zeta.txt']);
		}
	});

	it('opens the unstaged changes, then the staged ones, as --both', async () => {
		await runOn('git-cl.diffChangelistBoth', ['one', 'two']);
		expect(tabs()).toEqual([
			'unstaged alpha.txt', 'unstaged delta.txt', 'unstaged zeta.txt',
			'staged beta.txt', 'staged epsilon.txt', 'staged zeta.txt',
		]);
		if (hasGitCl) {
			const [unstaged, staged] = gitCl(cli, 'diff', 'one', 'two', '--both').output.split('=== Staged changes');
			expect(diffFiles(unstaged)).toEqual(['alpha.txt', 'delta.txt', 'zeta.txt']);
			expect(diffFiles(staged)).toEqual(['beta.txt', 'epsilon.txt', 'zeta.txt']);
		}
	});

	it('opens all changes of several changelists by default', async () => {
		await runOn('git-cl.diffChangelist', ['one', 'two']);
		expect(mock.opened.map(({ command }) => command)).toEqual(['vscode.diff', 'vscode.diff', 'vscode.open', 'vscode.open', 'vscode.open', 'vscode.diff']);
	});

	it('shows the staged deletion of a file git rm --cached kept', async () => {
		for (const repo of [ext, cli]) {
			git(repo, 'rm', '--quiet', '--cached', 'alpha.txt');
		}
		addToChangelists({ kept: ['alpha.txt'] });
		await runOn('git-cl.diffChangelistStaged', ['kept']);
		expect(tabs()).toEqual(['staged alpha.txt']);
		if (hasGitCl) {
			expect(diffFiles(gitCl(cli, 'diff', 'kept', '--staged').output)).toEqual(['alpha.txt']);
		}
	});

	it('leaves out files with merge conflicts, and says so', async () => {
		// Replace alpha.txt's index entry with unmerged ones (stages 1 to 3)
		const blob = git(ext, 'rev-parse', 'HEAD:alpha.txt').trim();
		execFileSync('git', ['update-index', '--index-info'], { cwd: ext, env: gitEnv, input: `0 ${'0'.repeat(40)}\talpha.txt\n` + [1, 2, 3].map(n => `100644 ${blob} ${n}\talpha.txt\n`).join('') });
		expect(git(ext, 'status', '--porcelain', 'alpha.txt')).toBe('UU alpha.txt\n');
		addToChangelists({ one: ['alpha.txt', 'beta.txt'] });
		await runOn('git-cl.diffChangelistBoth', ['one']);
		expect(tabs()).toEqual(['staged beta.txt']);
		expect(mock.log[0]).toMatch(/^warning: git-cl: Left out of the diff, as they have unresolved merge conflicts: alpha\.txt\./);
	});

	it('reads the versions the tabs compare', async () => {
		const read = (scheme: string, file: string) =>
			mock.contentProviders[scheme].provideTextDocumentContent(mock.Uri.from({ scheme, path: `/${file}` }));
		expect(await read('git-cl-head', 'zeta.txt')).toBe('zeta\n');
		expect(await read('git-cl-index', 'zeta.txt')).toBe('zeta staged\n');
		expect(await read('git-cl-index', 'epsilon.txt')).toBe(''); // deleted from the index
		expect(await read('git-cl-head', 'new.txt')).toBe(''); // not in HEAD
		expect(await read('git-cl-empty', 'delta.txt')).toBe('');
	});

	it('reads a file that replaced a directory, and a submodule as its commit', async () => {
		const read = (scheme: string, file: string) =>
			mock.contentProviders[scheme].provideTextDocumentContent(mock.Uri.from({ scheme, path: `/${file}` }));
		write(ext, 'dir/inner.txt', 'inner\n');
		git(ext, 'add', 'dir');
		git(ext, 'commit', '--quiet', '-m', 'Add dir');
		git(ext, 'rm', '--quiet', '-r', 'dir');
		write(ext, 'dir', 'now a file\n');
		git(ext, 'add', 'dir');
		const commit = git(ext, 'rev-parse', 'HEAD').trim();
		git(ext, 'update-index', '--add', '--cacheinfo', `160000,${commit},sub`);
		expect(await read('git-cl-head', 'dir')).toBe('');
		expect(await read('git-cl-index', 'dir')).toBe('now a file\n');
		expect(await read('git-cl-index', 'sub')).toBe(`Subproject commit ${commit}\n`);
		expect(await read('git-cl-head', 'sub')).toBe('');
	});

	it('diffs the changed files in a directory entry from an older version', async () => {
		for (const repo of [ext, cli]) {
			write(repo, 'sub/inner.txt', 'inner\n');
			git(repo, 'add', 'sub/inner.txt');
		}
		addToChangelists({ legacy: ['sub'] });
		await runOn('git-cl.diffChangelistStaged', ['legacy']);
		expect(tabs()).toEqual(['staged sub/inner.txt']);
		if (hasGitCl) {
			expect(diffFiles(gitCl(cli, 'diff', 'legacy', '--staged').output)).toEqual(['sub/inner.txt']);
		}
	});

	it('says so when there are no staged changes', async () => {
		addToChangelists({ clean: ['alpha.txt', 'new.txt'] });
		await runOn('git-cl.diffChangelistStaged', ['clean']);
		expect(mock.opened).toEqual([]);
		expect(mock.log).toEqual(['info: git-cl: No staged changes to diff in changelist "clean".']);
	});
});
