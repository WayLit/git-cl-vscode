import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as childProcess from 'child_process';
import * as path from 'path';
import {
	getGitRoot,
	getGitDir,
	getGitCommonDir,
	getGitStatus,
	gitAdd,
	gitReset,
	gitCheckout,
	gitCommit,
	gitDiff,
	gitStashPush,
	gitStashDrop,
	gitStashPop,
	gitStashList,
	getCurrentBranch,
	gitCheckoutBranch,
	gitBranchExists,
	gitCheckoutExistingBranch,
	literalPathspecs,
	stashEntryMatches,
	isRenameSource,
	parseGitStatus,
	findSplitRenames,
	dropStashCommit,
	NO_PRUNE_ENV,
} from './gitUtils';

// Mock child_process.execFile
vi.mock('child_process', () => ({
	execFile: vi.fn(),
}));

const mockedExecFile = vi.mocked(childProcess.execFile);

/** Helper to set up execFile mock to succeed with given stdout */
function mockExecSuccess(stdout: string) {
	mockedExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
		(callback as Function)(null, stdout, '');
		return {} as any;
	});
}

/** Helper to set up execFile mock to fail with given error */
function mockExecError(message: string) {
	mockedExecFile.mockImplementation((_cmd, _args, _opts, callback) => {
		const error = new Error(message);
		(callback as Function)(error, '', message);
		return {} as any;
	});
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('git directory resolution', () => {
	it('resolves a relative per-worktree git directory against the working directory', async () => {
		const cwd = path.resolve('project', 'nested');
		mockExecSuccess('../../.git/worktrees/feature\n');
		expect(await getGitDir(cwd)).toBe(path.resolve(cwd, '../../.git/worktrees/feature'));
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git', ['rev-parse', '--git-dir'], expect.objectContaining({ cwd }), expect.any(Function)
		);
	});

	it('preserves an absolute common git directory', async () => {
		const gitDir = path.resolve('project', '.git');
		mockExecSuccess(`${gitDir}\n`);
		expect(await getGitCommonDir(path.resolve('worktree'))).toBe(gitDir);
	});

	it('reports failure to resolve the per-worktree directory', async () => {
		mockExecError('not a git repository');
		await expect(getGitDir(path.resolve('project'))).rejects.toThrow('git rev-parse failed');
	});
});

// ── getGitRoot ──────────────────────────────────────────────────────────────

describe('getGitRoot', () => {
	it('returns trimmed git root path', async () => {
		mockExecSuccess('/home/user/project\n');
		const root = await getGitRoot('/home/user/project/src');
		expect(root).toBe('/home/user/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['rev-parse', '--show-toplevel'],
			expect.objectContaining({ cwd: '/home/user/project/src' }),
			expect.any(Function)
		);
	});

	it('rejects on git error', async () => {
		mockExecError('not a git repository');
		await expect(getGitRoot('/tmp')).rejects.toThrow('git rev-parse failed');
	});
});

// ── getGitStatus ────────────────────────────────────────────────────────────

describe('getGitStatus', () => {
	it('runs git status --porcelain -z and parses NUL-separated entries', async () => {
		mockExecSuccess(' M src/modified.ts\0?? newfile.ts\0A  src/added.ts\0D  deleted.ts\0');
		const status = await getGitStatus('/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git', ['status', '--porcelain', '-z', '--untracked-files=all'], expect.objectContaining({ cwd: '/project' }), expect.any(Function)
		);
		expect(status.get('src/modified.ts')).toBe(' M');
		expect(status.get('newfile.ts')).toBe('??');
		expect(status.get('src/added.ts')).toBe('A ');
		expect(status.get('deleted.ts')).toBe('D ');
	});

	it('parses all git status codes', async () => {
		const codes = [' M', 'M ', 'MM', 'A ', 'AM', ' D', 'D ', 'MD', ' A', ' T', 'UU', '??'];
		mockExecSuccess(codes.map((c, i) => `${c} f${i}.ts\0`).join(''));
		const status = await getGitStatus('/project');
		expect([...status.entries()]).toEqual(codes.map((c, i) => [`f${i}.ts`, c]));
	});

	it('keeps paths with spaces, quotes and non-ASCII characters as they are', async () => {
		mockExecSuccess(' M a b.txt\0?? ü.txt\0 M say "hi".txt\0');
		const status = await getGitStatus('/project');
		expect([...status.keys()]).toEqual(['a b.txt', 'ü.txt', 'say "hi".txt']);
	});

	it('records both paths of a rename: the old one as a staged deletion', async () => {
		// -z prints the new path, then the original path in its own field
		mockExecSuccess('R  new.ts\0old.ts\0 M other.ts\0');
		const status = await getGitStatus('/project');
		expect(status.get('new.ts')).toBe('R ');
		expect(status.get('old.ts')).toBe('D ');
		expect(status.get('other.ts')).toBe(' M');
	});

	it('marks the old path of a rename so it is not listed as a change of its own', () => {
		const status = parseGitStatus('R  new.ts\0old.ts\0 M other.ts\0');
		expect(isRenameSource(status, 'old.ts')).toBe(true);
		expect(isRenameSource(status, 'new.ts')).toBe(false);
		expect(isRenameSource(status, 'other.ts')).toBe(false);
		expect(isRenameSource(new Map([['old.ts', 'D ']]), 'old.ts')).toBe(false);
		// An old path that is also listed on its own is a real change
		expect(isRenameSource(parseGitStatus('RM new.ts\0old.ts\0?? old.ts\0'), 'old.ts')).toBe(false);
	});

	it('finds renames of which only one side is being committed', () => {
		const status = parseGitStatus('R  new.ts\0old.ts\0R  b2.ts\0b1.ts\0 M x.ts\0');
		expect(findSplitRenames(['new.ts', 'old.ts', 'x.ts', 'b1.ts', 'b2.ts'], status)).toEqual([]);
		expect(findSplitRenames(['new.ts', 'b1.ts'], status)).toEqual([
			{ present: 'new.ts', missing: 'old.ts', missingIsOld: true },
			{ present: 'b1.ts', missing: 'b2.ts', missingIsOld: false },
		]);
	});

	it('does not record the source of a copy, and keeps a real status of the old path', async () => {
		mockExecSuccess('C  copy.ts\0orig.ts\0 M other.ts\0');
		const status = await getGitStatus('/project');
		expect(status.has('orig.ts')).toBe(false);
		expect(status.get('copy.ts')).toBe('C ');
		mockExecSuccess('RM new.ts\0old.ts\0?? old.ts\0');
		const renamed = await getGitStatus('/project');
		expect(renamed.get('old.ts')).toBe('??');
	});

	it('returns empty map for clean repo', async () => {
		mockExecSuccess('');
		const status = await getGitStatus('/project');
		expect(status.size).toBe(0);
	});
});

describe('literalPathspecs', () => {
	const saved = process.env.GIT_LITERAL_PATHSPECS;
	afterEach(() => {
		if (saved === undefined) {
			delete process.env.GIT_LITERAL_PATHSPECS;
		} else {
			process.env.GIT_LITERAL_PATHSPECS = saved;
		}
	});

	it('prefixes each path with :(literal)', () => {
		delete process.env.GIT_LITERAL_PATHSPECS;
		expect(literalPathspecs(['[ab].txt', ':x'])).toEqual([':(literal)[ab].txt', ':(literal):x']);
	});

	it('leaves paths alone when GIT_LITERAL_PATHSPECS is set, since Git then rejects the prefix', () => {
		process.env.GIT_LITERAL_PATHSPECS = '1';
		expect(literalPathspecs(['[ab].txt'])).toEqual(['[ab].txt']);
	});
});

// ── gitAdd ──────────────────────────────────────────────────────────────────

describe('gitAdd', () => {
	it('calls git add with file list', async () => {
		mockExecSuccess('');
		await gitAdd(['a.ts', 'b.ts'], '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['add', '--', ':(literal)a.ts', ':(literal)b.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('does nothing for empty file list', async () => {
		await gitAdd([], '/project');
		expect(mockedExecFile).not.toHaveBeenCalled();
	});

	it('rejects on git error', async () => {
		mockExecError('fatal: pathspec did not match');
		await expect(gitAdd(['nonexistent.ts'], '/project')).rejects.toThrow('git add failed');
	});
});

// ── gitReset ────────────────────────────────────────────────────────────────

describe('gitReset', () => {
	it('calls git reset HEAD with file list', async () => {
		mockExecSuccess('');
		await gitReset(['a.ts'], '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['reset', '--quiet', 'HEAD', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('does nothing for empty file list', async () => {
		await gitReset([], '/project');
		expect(mockedExecFile).not.toHaveBeenCalled();
	});

	it('rejects on git error', async () => {
		mockExecError('fatal: ambiguous argument');
		await expect(gitReset(['nonexistent.ts'], '/project')).rejects.toThrow('git reset failed');
	});
});

// ── gitCheckout ─────────────────────────────────────────────────────────────

describe('gitCheckout', () => {
	it('calls git checkout HEAD with file list', async () => {
		mockExecSuccess('');
		await gitCheckout(['a.ts'], '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['checkout', 'HEAD', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('does nothing for empty file list', async () => {
		await gitCheckout([], '/project');
		expect(mockedExecFile).not.toHaveBeenCalled();
	});

	it('rejects on git error', async () => {
		mockExecError('error: pathspec did not match');
		await expect(gitCheckout(['nonexistent.ts'], '/project')).rejects.toThrow('git checkout failed');
	});
});

// ── gitCommit ───────────────────────────────────────────────────────────────

describe('gitCommit', () => {
	it('commits only the given paths, leaving other staged files alone, and skips a prune hook', async () => {
		mockExecSuccess('');
		await gitCommit(['a.ts'], 'fix bug', '/project');
		expect(mockedExecFile).toHaveBeenCalledTimes(1);
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['commit', '-m', 'fix bug', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project', env: expect.objectContaining({ [NO_PRUNE_ENV]: '1' }) }),
			expect.any(Function)
		);
	});

	it('rejects with empty files', async () => {
		await expect(gitCommit([], 'msg', '/project')).rejects.toThrow('No files');
	});

	it('rejects with empty message', async () => {
		await expect(gitCommit(['a.ts'], '', '/project')).rejects.toThrow('empty');
	});

	it('rejects with whitespace-only message', async () => {
		await expect(gitCommit(['a.ts'], '   ', '/project')).rejects.toThrow('empty');
	});
});

// ── gitDiff ─────────────────────────────────────────────────────────────────

describe('gitDiff', () => {
	it('calls git diff with files', async () => {
		mockExecSuccess('diff output');
		const result = await gitDiff(['a.ts'], '/project');
		expect(result).toBe('diff output');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['diff', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('passes --staged flag when requested', async () => {
		mockExecSuccess('');
		await gitDiff(['a.ts'], '/project', { staged: true });
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['diff', '--staged', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('works with no files', async () => {
		mockExecSuccess('');
		await gitDiff([], '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['diff'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

// ── gitStashPush ────────────────────────────────────────────────────────────

describe('gitStashPush', () => {
	it('calls git stash push with message', async () => {
		mockExecSuccess('');
		await gitStashPush('my-stash', '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['stash', 'push', '-m', 'my-stash'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('includes files when specified', async () => {
		mockExecSuccess('');
		await gitStashPush('msg', '/project', ['a.ts', 'b.ts']);
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['stash', 'push', '-m', 'msg', '--', ':(literal)a.ts', ':(literal)b.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('adds --include-untracked when requested', async () => {
		mockExecSuccess('');
		await gitStashPush('msg', '/project', ['a.ts'], { includeUntracked: true });
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['stash', 'push', '-m', 'msg', '--include-untracked', '--', ':(literal)a.ts'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

// ── gitStashDrop ────────────────────────────────────────────────────────────

describe('gitStashDrop', () => {
	it('calls git stash drop with ref', async () => {
		mockExecSuccess('');
		await gitStashDrop('stash@{0}', '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['stash', 'drop', 'stash@{0}'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

// ── gitStashPop ─────────────────────────────────────────────────────────────

describe('gitStashPop', () => {
	it('calls git stash pop with ref', async () => {
		mockExecSuccess('');
		await gitStashPop('stash@{1}', '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['stash', 'pop', 'stash@{1}'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

// ── gitStashList ────────────────────────────────────────────────────────────

describe('gitStashList', () => {
	it('parses stash list entries with their commit hashes', async () => {
		mockExecSuccess(
			'stash@{0}\0aaa111\0On main: git-cl-stash:feature:2026-01-01\n' +
			'stash@{1}\0bbb222\0On main: some other stash\n'
		);
		const entries = await gitStashList('/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git', ['stash', 'list', '--format=%gd%x00%H%x00%gs'], expect.anything(), expect.any(Function)
		);
		expect(entries).toEqual([
			{ ref: 'stash@{0}', commit: 'aaa111', message: 'On main: git-cl-stash:feature:2026-01-01' },
			{ ref: 'stash@{1}', commit: 'bbb222', message: 'On main: some other stash' },
		]);
	});

	it('returns empty array for no stashes', async () => {
		mockExecSuccess('');
		const entries = await gitStashList('/project');
		expect(entries).toEqual([]);
	});

	it('returns null on error, so a Git failure never looks like an empty stash list', async () => {
		mockExecError('fatal: something broke');
		const entries = await gitStashList('/project');
		expect(entries).toBeNull();
	});
});

describe('stashEntryMatches', () => {
	const entry = { ref: 'stash@{0}', commit: 'abc123', message: 'On main: git-cl-stash:one:20261125_191830' };

	it('matches by stash_commit when the record has one, ignoring the message', () => {
		expect(stashEntryMatches(entry, { stash_commit: 'abc123', stash_message: 'other' }, 'one')).toBe(true);
		// Same message from another worktree, different stash
		expect(stashEntryMatches(entry, { stash_commit: 'def456', stash_message: 'git-cl-stash:one:20261125_191830' }, 'one')).toBe(false);
	});

	it('falls back to the full stash_message', () => {
		expect(stashEntryMatches(entry, { stash_message: 'git-cl-stash:one:20261125_191830' }, 'one')).toBe(true);
		expect(stashEntryMatches(entry, { stash_message: 'git-cl-stash:one:2026' }, 'one')).toBe(false);
	});

	it('falls back to the name prefix for records without either', () => {
		expect(stashEntryMatches(entry, {}, 'one')).toBe(true);
		expect(stashEntryMatches(entry, {}, 'on')).toBe(false);
	});
});

// ── getCurrentBranch ────────────────────────────────────────────────────────

describe('getCurrentBranch', () => {
	it('returns branch name', async () => {
		mockExecSuccess('main\n');
		const branch = await getCurrentBranch('/project');
		expect(branch).toBe('main');
	});

	it('returns null in detached HEAD state', async () => {
		mockExecError('fatal: ref HEAD is not a symbolic ref');
		const branch = await getCurrentBranch('/project');
		expect(branch).toBeNull();
	});

	it('returns null for empty output', async () => {
		mockExecSuccess('');
		const branch = await getCurrentBranch('/project');
		expect(branch).toBeNull();
	});
});

// ── gitCheckoutBranch ───────────────────────────────────────────────────────

describe('gitCheckoutBranch', () => {
	it('creates and switches to new branch', async () => {
		mockExecSuccess('');
		await gitCheckoutBranch('feature', '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['checkout', '-b', 'feature'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});

	it('creates branch from specified base', async () => {
		mockExecSuccess('');
		await gitCheckoutBranch('feature', '/project', 'main');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['checkout', '-b', 'feature', 'main'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

// ── gitBranchExists ─────────────────────────────────────────────────────────

describe('gitBranchExists', () => {
	it('returns true when branch exists', async () => {
		mockExecSuccess('abc123\n');
		const exists = await gitBranchExists('main', '/project');
		expect(exists).toBe(true);
	});

	it('returns false when branch does not exist', async () => {
		mockExecError('fatal: not a valid object name');
		const exists = await gitBranchExists('nonexistent', '/project');
		expect(exists).toBe(false);
	});
});

// ── gitCheckoutExistingBranch ───────────────────────────────────────────────

describe('gitCheckoutExistingBranch', () => {
	it('switches to existing branch', async () => {
		mockExecSuccess('');
		await gitCheckoutExistingBranch('main', '/project');
		expect(mockedExecFile).toHaveBeenCalledWith(
			'git',
			['checkout', 'main'],
			expect.objectContaining({ cwd: '/project' }),
			expect.any(Function)
		);
	});
});

describe('stashEntryMatches with a stash stored by message alone', () => {
	it('matches a subject that is exactly the message', () => {
		const entry = { ref: 'stash@{0}', commit: 'c', message: 'git-cl-stash:one:t' };
		expect(stashEntryMatches(entry, { stash_message: 'git-cl-stash:one:t' }, 'one')).toBe(true);
		expect(stashEntryMatches(entry, { stash_message: 'git-cl-stash:one:u' }, 'one')).toBe(false);
	});
});

describe('dropStashCommit', () => {
	const ours = 'a'.repeat(40);
	const other = 'b'.repeat(40);

	/** Answer each git call by its subcommand; record the calls. */
	function mockGit(answers: Record<string, string>): string[][] {
		const calls: string[][] = [];
		mockedExecFile.mockImplementation((_cmd, args, _opts, callback) => {
			calls.push(args as string[]);
			const key = (args as string[]).slice(0, 2).join(' ');
			(callback as Function)(null, answers[key] ?? answers[(args as string[])[0]] ?? '', '');
			return { stdin: { end: vi.fn(), on: vi.fn() } } as any;
		});
		return calls;
	}

	it('drops its stash when Git reports dropping that commit', async () => {
		const calls = mockGit({
			'stash list': `stash@{1}\0${ours}\0On main: git-cl-stash:one:t\n`,
			'stash drop': `Dropped stash@{1} (${ours})\n`,
		});
		expect(await dropStashCommit(ours, '/repo')).toBe(true);
		expect(calls.map(c => c[0] + ' ' + c[1])).toEqual(['stash list', 'stash drop']);
	});

	it('stores back a different stash dropped after the list shifted', async () => {
		const calls = mockGit({
			'stash list': `stash@{1}\0${ours}\0On main: git-cl-stash:one:t\n`,
			'stash drop': `Dropped stash@{1} (${other})\n`,
			show: 'On main: unrelated\n',
		});
		expect(await dropStashCommit(ours, '/repo')).toBe(false);
		expect(calls[calls.length - 1]).toEqual(['stash', 'store', '--quiet', '-m', 'On main: unrelated', other]);
	});

	it('names the other stash if it cannot be stored back', async () => {
		mockedExecFile.mockImplementation((_cmd, args, _opts, callback) => {
			const a = args as string[];
			if (a[0] === 'stash' && a[1] === 'store') {
				(callback as Function)(new Error('lock'), '', 'cannot lock ref');
			} else {
				const out = a[1] === 'list' ? `stash@{1}\0${ours}\0On main: x\n`
					: a[1] === 'drop' ? `Dropped stash@{1} (${other})\n` : 'On main: y\n';
				(callback as Function)(null, out, '');
			}
			return { stdin: { end: vi.fn(), on: vi.fn() } } as any;
		});
		await expect(dropStashCommit(ours, '/repo')).rejects.toThrow(`git stash store ${other}`);
	});

	it('does nothing when its stash is no longer listed', async () => {
		const calls = mockGit({ 'stash list': `stash@{0}\0${other}\0On main: x\n` });
		expect(await dropStashCommit(ours, '/repo')).toBe(false);
		expect(calls).toHaveLength(1);
	});
});
