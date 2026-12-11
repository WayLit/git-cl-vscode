/**
 * Runs the stash, status and commit helpers against real Git repositories,
 * for the cases from git-cl that mocks cannot show (BHFock/git-cl #71, #74,
 * #76, #81, #89, #90).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	applyStashedChangelist,
	findStashEntryUnambiguous,
	dropStashCommit,
	findOrphanedStashes,
	getGitStatus,
	findStashEntry,
	gitCommit,
	gitStashPush,
	findMergeConflicts,
	getPathsInHead,
	isValidBranchName,
	getStagedPaths,
	getGitDir,
	getGitRoot,
} from './gitUtils';

let repo: string;

function git(...args: string[]): string {
	return execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
	fs.writeFileSync(path.join(repo, file), content);
}

function read(file: string): string {
	return fs.readFileSync(path.join(repo, file), 'utf-8');
}

/** Stash the way the extension does: path-limited, untracked files included. */
async function stash(name: string, files: string[], untracked = false): Promise<{ message: string; commit: string }> {
	const message = `git-cl-stash:${name}:2026-12-11T00:00:00.000Z`;
	await gitStashPush(message, repo, files, { includeUntracked: untracked });
	return { message, commit: (await findStashEntry({ stash_message: message }, name, repo))!.commit };
}

beforeEach(() => {
	repo = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-int-'));
	git('init', '-q', '-b', 'main');
	git('config', 'user.name', 'Test');
	git('config', 'user.email', 'test@example.com');
	git('config', 'commit.gpgsign', 'false');
	write('a.txt', 'a\n');
	write('b.txt', 'b\n');
	git('add', '.');
	git('commit', '-q', '-m', 'init');
});

afterEach(() => {
	fs.rmSync(repo, { recursive: true, force: true });
});

describe('getGitStatus against git', () => {
	it('matches changelist entries for names with spaces and non-ASCII characters (#74)', async () => {
		write('a b.txt', 'x');
		write('ü.txt', 'x');
		const status = await getGitStatus(repo);
		expect(status.get('a b.txt')).toBe('??');
		expect(status.get('ü.txt')).toBe('??');
	});

	it('keeps the old path of a staged rename as a staged deletion (#71)', async () => {
		git('mv', 'a.txt', 'renamed.txt');
		const status = await getGitStatus(repo);
		expect(status.get('renamed.txt')).toBe('R ');
		expect(status.get('a.txt')).toBe('D ');
	});
});

describe('status details git-cl relies on', () => {
	it('lists untracked files inside a new directory one by one', async () => {
		write('newdir/sub/n.txt', 'x');
		const status = await getGitStatus(repo);
		expect(status.get('newdir/sub/n.txt')).toBe('??');
		expect(status.has('newdir/')).toBe(false);
	});

	it('lists a staged deletion of a file still in the work tree (git rm --cached) as staged', async () => {
		git('rm', '-q', '--cached', 'a.txt');
		// The status map has it as untracked, as git-cl's does, so Commit leaves it out
		expect((await getGitStatus(repo)).get('a.txt')).toBe('??');
		expect([...await getStagedPaths(repo)]).toEqual(['a.txt']);
	});

	it('reads a status longer than 10 MiB', async () => {
		const dir = path.join(repo, 'big');
		fs.mkdirSync(dir);
		const name = 'x'.repeat(200);
		for (let i = 0; i < 60000; i++) {
			fs.writeFileSync(path.join(dir, `${name}${i}`), '');
		}
		expect((await getGitStatus(repo)).size).toBe(60000);
	}, 60000);

	it('finds unresolved merge conflicts', async () => {
		git('checkout', '-q', '-b', 'other');
		write('a.txt', 'theirs\n');
		git('commit', '-q', '-am', 'theirs');
		git('checkout', '-q', 'main');
		write('a.txt', 'ours\n');
		git('commit', '-q', '-am', 'ours');
		expect(() => git('merge', '-q', 'other')).toThrow();
		expect(findMergeConflicts(await getGitStatus(repo))).toEqual(['a.txt']);
		git('merge', '--abort');
		expect(findMergeConflicts(await getGitStatus(repo))).toEqual([]);
	});

	it('tells which paths are in HEAD', async () => {
		write('new.txt', 'x');
		git('add', 'new.txt');
		write('untracked.txt', 'x');
		expect([...await getPathsInHead(['a.txt', 'new.txt', 'untracked.txt', '[ab].txt'], repo)]).toEqual(['a.txt']);
	});

	it('checks branch names with Git\'s rules', async () => {
		expect(await isValidBranchName('feature/x', repo)).toBe(true);
		expect(await isValidBranchName('bad..name', repo)).toBe(false);
		expect(await isValidBranchName('-x', repo)).toBe(false);
	});
});

describe('git directories', () => {
	it('keeps a trailing space in a worktree path', async () => {
		const wt = path.join(repo, '..', `${path.basename(repo)}-wt `);
		git('worktree', 'add', '-q', wt, '-b', 'wt');
		try {
			expect(await getGitRoot(wt)).toBe(fs.realpathSync(wt));
			expect(fs.existsSync(path.join(await getGitDir(wt), 'HEAD'))).toBe(true);
		} finally {
			git('worktree', 'remove', '--force', wt);
		}
	});
});

describe('literal pathspecs against git (#89)', () => {
	it('stashes a file named [ab].txt without also stashing a.txt', async () => {
		write('[ab].txt', 'x\n');
		git('add', '[ab].txt');
		git('commit', '-q', '-m', 'brackets');
		write('[ab].txt', 'changed\n');
		write('a.txt', 'changed\n');
		await stash('one', ['[ab].txt']);
		expect(read('a.txt')).toBe('changed\n');
		expect(read('[ab].txt')).toBe('x\n');
	});
});

describe('gitCommit against git', () => {
	it('commits only the changelist, leaving files staged by others staged', async () => {
		write('a.txt', 'mine\n');
		write('b.txt', 'theirs\n');
		git('add', 'b.txt');
		await gitCommit(['a.txt'], 'only a', repo);
		expect(git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('a.txt');
		expect((await getGitStatus(repo)).get('b.txt')).toBe('M ');
	});

	/** A merge whose conflict in a.txt is edited, and with markResolved also marked resolved (git add). */
	function startConflictedMerge(markResolved = true): void {
		git('checkout', '-q', '-b', 'other');
		write('a.txt', 'other\n');
		git('commit', '-q', '-am', 'other');
		git('checkout', '-q', 'main');
		write('a.txt', 'main\n');
		git('commit', '-q', '-am', 'main');
		try { git('merge', '-q', 'other'); } catch { /* conflict expected */ }
		write('a.txt', 'resolved\n');
		if (markResolved) {
			git('add', 'a.txt');
		}
	}

	it('refuses a merge commit while the changelist\'s file is still unmerged', async () => {
		startConflictedMerge(false);
		const head = git('rev-parse', 'HEAD');
		await expect(gitCommit(['a.txt'], 'merge', repo)).rejects.toThrow('unresolved');
		expect(git('rev-parse', 'HEAD')).toBe(head);
		expect(git('ls-files', '-u')).not.toBe('');
	});

	it('completes a resolved merge when the changelist holds every change', async () => {
		startConflictedMerge();
		await gitCommit(['a.txt'], 'merge', repo);
		expect(git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(3);
		expect(read('a.txt')).toBe('resolved\n');
	});

	it('does not commit files under a path that has become a directory', async () => {
		startConflictedMerge();
		const head = git('rev-parse', 'HEAD');
		fs.rmSync(path.join(repo, 'a.txt'));
		fs.mkdirSync(path.join(repo, 'a.txt'));
		write('a.txt/local.json', '{}\n');
		// The file a.txt is gone, so its deletion is committed, but not what is under the directory
		await gitCommit(['a.txt'], 'merge', repo);
		expect(git('rev-parse', 'HEAD^1')).toBe(head);
		expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('b.txt\n');
		expect(git('ls-files', '--', 'a.txt/local.json')).toBe('');
	});

	it('puts the index back when the merge commit is rejected', async () => {
		startConflictedMerge();
		write('a.txt', 'edited again\n');
		fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
		await expect(gitCommit(['a.txt'], 'merge', repo)).rejects.toThrow();
		// The staged resolution is still staged, not replaced by the work tree
		expect(git('show', ':a.txt')).toBe('resolved\n');
		expect(fs.readdirSync(path.join(repo, '.git')).filter(f => f.includes('git-cl-'))).toEqual([]);
	});

	it('refuses a merge commit that would take staged changes outside the changelist', async () => {
		startConflictedMerge();
		// Staged deletion, then recreated: status shows it as untracked too
		git('rm', '-q', '--cached', 'b.txt');
		await expect(gitCommit(['a.txt'], 'merge', repo)).rejects.toThrow(/b\.txt/);
		expect(git('rev-parse', '-q', '--verify', 'MERGE_HEAD').trim()).not.toBe('');
	});
});

describe('findStashEntry and findOrphanedStashes', () => {
	it('tells apart two stashes with the same message by their commit (#81)', async () => {
		write('a.txt', 'first\n');
		const first = await stash('one', ['a.txt']);
		write('a.txt', 'second\n');
		const second = await stash('one', ['a.txt']);
		expect(first.message).toBe(second.message);
		expect((await findStashEntry({ stash_commit: first.commit, stash_message: first.message }, 'one', repo))?.ref).toBe('stash@{1}');
		expect((await findStashEntry({ stash_commit: second.commit, stash_message: second.message }, 'one', repo))?.ref).toBe('stash@{0}');
	});

	it('finds records whose stash was dropped outside git-cl', async () => {
		write('a.txt', 'x\n');
		const kept = await stash('kept', ['a.txt']);
		write('b.txt', 'y\n');
		const dropped = await stash('dropped', ['b.txt']);
		git('stash', 'drop', '-q', 'stash@{0}');
		const records = {
			kept: { stash_commit: kept.commit },
			dropped: { stash_commit: dropped.commit },
			legacy: { stash_message: 'git-cl-stash:legacy:whenever' },
		};
		expect(await findOrphanedStashes(records, repo)).toEqual(['dropped', 'legacy']);
	});
});

describe('applyStashedChangelist', () => {
	it('restores staged and unstaged parts of a file (#76)', async () => {
		write('a.txt', 'staged\n');
		git('add', 'a.txt');
		write('a.txt', 'staged and more\n');
		const { commit } = await stash('one', ['a.txt']);
		expect((await getGitStatus(repo)).has('a.txt')).toBe(false);

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', notRestored: [], indexRestoreFailed: false, unfiltered: false, stashKept: false, dropFailed: false });
		expect((await getGitStatus(repo)).get('a.txt')).toBe('MM');
		expect(git('show', ':a.txt')).toBe('staged\n');
		expect(read('a.txt')).toBe('staged and more\n');
		expect(git('stash', 'list')).toBe('');
	});

	it('does not bring back staged files of other changelists (#90)', async () => {
		// b-new.txt belongs to another changelist and is staged when "one" is stashed
		write('b-new.txt', 'other\n');
		git('add', 'b-new.txt');
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		// The other changelist's file is dropped in the meantime
		git('rm', '-q', '-f', 'b-new.txt');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result.outcome).toBe('applied');
		expect(fs.existsSync(path.join(repo, 'b-new.txt'))).toBe(false);
		expect(read('a.txt')).toBe('mine\n');
	});

	it('restores untracked files as untracked, stashed with --include-untracked', async () => {
		write('new.txt', 'new\n');
		write('a.txt', 'mod\n');
		const { commit } = await stash('one', ['a.txt', 'new.txt'], true);
		expect(fs.existsSync(path.join(repo, 'new.txt'))).toBe(false);

		const result = await applyStashedChangelist(commit, ['a.txt', 'new.txt'], ['new.txt'], repo);
		expect(result.outcome).toBe('applied');
		const status = await getGitStatus(repo);
		expect(status.get('new.txt')).toBe('??');
		expect(status.get('a.txt')).toBe(' M');
	});

	it('unstashes a record stashed the way git-cl does (untracked files added to the index first)', async () => {
		write('new.txt', 'new\n');
		git('add', 'new.txt');
		const { commit } = await stash('one', ['new.txt']);
		expect(fs.existsSync(path.join(repo, 'new.txt'))).toBe(false);

		const result = await applyStashedChangelist(commit, ['new.txt'], ['new.txt'], repo);
		expect(result.outcome).toBe('applied');
		expect((await getGitStatus(repo)).get('new.txt')).toBe('??');
	});

	it('leaves a staged change unstaged when the file changed on the branch since', async () => {
		write('a.txt', 'staged\n');
		git('add', 'a.txt');
		const { commit } = await stash('one', ['a.txt']);
		write('a.txt', 'a\nbranch line\n');
		git('commit', '-q', '-am', 'branch change');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		// Applying the change on a different base conflicts or merges; either way the index is not taken from the stash
		if (result.outcome === 'applied') {
			expect(result.notRestored).toEqual(['a.txt']);
		} else {
			expect(result.outcome).toBe('conflict');
		}
	});

	it('keeps the stash when a staged version could not be restored, since it may be the only copy', async () => {
		write('a.txt', '1\n2\n3\n4\n5\n6\n7\n');
		git('commit', '-q', '-am', 'lines');
		write('a.txt', '1\n2\n3\n4\n5\n6\nstaged only\n');
		git('add', 'a.txt');
		write('a.txt', '1\n2\n3\n4\n5\n6\nworking\n');
		const { commit } = await stash('one', ['a.txt']);
		write('a.txt', 'branch\n2\n3\n4\n5\n6\n7\n');
		git('commit', '-q', '-am', 'branch change');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', notRestored: ['a.txt'], stashKept: true });
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
		expect(git('show', `${commit}^2:a.txt`)).toContain('staged only');
	});

	it('does not restore a stashed index entry over a mode change made on the branch', async () => {
		write('a.txt', 'staged\n');
		git('add', 'a.txt');
		const { commit } = await stash('one', ['a.txt']);
		// Both: the index bit works without core.filemode, the file bit keeps the work tree in step
		fs.chmodSync(path.join(repo, 'a.txt'), 0o755);
		git('update-index', '--chmod=+x', 'a.txt');
		git('commit', '-q', '-m', 'make executable');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', notRestored: ['a.txt'] });
		expect(git('ls-files', '-s', 'a.txt')).toMatch(/^100755 /);
	});

	it('reports a conflict and keeps the stash', async () => {
		write('a.txt', 'stashed\n');
		const { commit } = await stash('one', ['a.txt']);
		write('a.txt', 'committed\n');
		git('commit', '-q', '-am', 'conflicting');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result.outcome).toBe('conflict');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('refuses, changing nothing, when the index already has merge conflicts', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		git('checkout', '-q', '-b', 'other');
		write('b.txt', 'other\n');
		git('commit', '-q', '-am', 'other');
		git('checkout', '-q', 'main');
		write('b.txt', 'main\n');
		git('commit', '-q', '-am', 'main');
		try { git('merge', '-q', 'other'); } catch { /* conflict expected */ }

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result.outcome).toBe('failed');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('refuses a record without files, which would otherwise cover the whole stash', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		const result = await applyStashedChangelist(commit, [], [], repo);
		expect(result.outcome).toBe('failed');
		expect(read('a.txt')).toBe('a\n');
	});

	it('only unstages "untracked" paths that belong to the changelist', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		write('b.txt', 'staged by the user\n');
		git('add', 'b.txt');
		const result = await applyStashedChangelist(commit, ['a.txt'], ['b.txt'], repo);
		expect(result.outcome).toBe('applied');
		expect((await getGitStatus(repo)).get('b.txt')).toBe('M ');
	});

	it('restores a deletion under a directory listed in the record', async () => {
		fs.mkdirSync(path.join(repo, 'dir'));
		write('dir/gone.txt', 'x\n');
		write('dir/kept.txt', 'y\n');
		git('add', '.');
		git('commit', '-q', '-m', 'dir');
		fs.rmSync(path.join(repo, 'dir/gone.txt'));
		write('dir/kept.txt', 'changed\n');
		write('a.txt', 'other\n');
		const { commit } = await stash('one', ['dir/gone.txt', 'dir/kept.txt', 'a.txt']);
		const result = await applyStashedChangelist(commit, ['dir/'], [], repo);
		expect(result.outcome).toBe('applied');
		expect(fs.existsSync(path.join(repo, 'dir/gone.txt'))).toBe(false);
		expect(read('dir/kept.txt')).toBe('changed\n');
		expect(read('a.txt')).toBe('a\n');
	});

	it('reports several stashes matching a legacy record by prefix as ambiguous', async () => {
		write('a.txt', 'one\n');
		const first = await stash('one', ['a.txt']);
		expect(await findStashEntryUnambiguous({}, 'one', repo)).toMatchObject({ commit: first.commit });
		write('a.txt', 'two\n');
		const second = await stash('one', ['a.txt']);
		expect(await findStashEntryUnambiguous({}, 'one', repo)).toMatchObject({ ambiguous: [{ commit: second.commit }, { commit: first.commit }] });
		expect(await findStashEntryUnambiguous({ stash_commit: first.commit }, 'one', repo)).toMatchObject({ commit: first.commit });
		// The test helper gives both the same message
		expect(await findStashEntryUnambiguous({ stash_message: second.message }, 'one', repo)).toMatchObject({ ambiguous: [{ commit: second.commit }, { commit: first.commit }] });
		expect(await findStashEntryUnambiguous({ stash_commit: second.commit }, 'one', repo)).toMatchObject({ commit: second.commit });
	});

	it('keeps a stash that also changes files outside the record', async () => {
		write('a.txt', 'mine\n');
		write('b.txt', 'other\n');
		const { commit } = await stash('one', ['a.txt', 'b.txt']);
		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', otherFiles: ['b.txt'], stashKept: true });
		expect(read('a.txt')).toBe('mine\n');
		expect(read('b.txt')).toBe('b\n');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('drops the stash when the only other path in it is a file still staged for another changelist', async () => {
		// git stash of some paths records the whole index, but leaves b.txt staged
		write('b.txt', 'staged elsewhere\n');
		git('add', 'b.txt');
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		expect(git('diff', '--cached', '--name-only')).toBe('b.txt\n');
		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', otherFiles: [], stashKept: false });
		expect(read('a.txt')).toBe('mine\n');
		expect(git('stash', 'list')).toBe('');
	});

	it('keeps the stash when another file it recorded as staged is no longer staged so', async () => {
		write('b.txt', 'staged elsewhere\n');
		git('add', 'b.txt');
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		git('reset', '-q', '--', 'b.txt');
		git('checkout', '--', 'b.txt');
		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', otherFiles: ['b.txt'], stashKept: true });
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('restores only the record\'s untracked files from the stash', async () => {
		write('u1.txt', 'one\n');
		write('u2.txt', 'two\n');
		const { commit } = await stash('one', ['u1.txt', 'u2.txt'], true);
		write('u2.txt', 'in the way\n');
		const result = await applyStashedChangelist(commit, ['u1.txt'], ['u1.txt'], repo);
		// Not in the way: u2.txt is filtered out of the stash's untracked files
		expect(result).toMatchObject({ outcome: 'applied', otherFiles: ['u2.txt'], stashKept: true });
		expect(read('u1.txt')).toBe('one\n');
		expect(read('u2.txt')).toBe('in the way\n');
	});

	it('unstages only the files an untracked directory brought back', async () => {
		fs.mkdirSync(path.join(repo, 'dir'));
		write('dir/new.txt', 'new\n');
		const { commit } = await stash('one', ['dir/'], true);
		// Staged by the user meanwhile, with a further unstaged edit
		write('dir/mine.txt', 'staged\n');
		git('add', 'dir/mine.txt');
		write('dir/mine.txt', 'staged and edited\n');
		const result = await applyStashedChangelist(commit, ['dir/'], ['dir/'], repo);
		expect(result.outcome).toBe('applied');
		const status = await getGitStatus(repo);
		expect(status.get('dir/new.txt')).toBe('??');
		expect(status.get('dir/mine.txt')).toBe('AM');
	});

	// Only Git versions that honor stash.index (newer than 2.43) can tell the difference
	it('restores the index itself even with stash.index set', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		write('b.txt', 'staged by the user\n');
		git('add', 'b.txt');
		write('b.txt', 'staged, then edited\n');
		git('config', 'stash.index', 'true');
		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result.outcome).toBe('applied');
		expect((await getGitStatus(repo)).get('a.txt')).toBe(' M');
	});

	it('ignores an inherited GIT_ICASE_PATHSPECS', async () => {
		write('a.txt', 'mine\n');
		write('b.txt', 'other\n');
		const { commit } = await stash('one', ['a.txt', 'b.txt']);
		process.env.GIT_ICASE_PATHSPECS = '1';
		try {
			const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
			expect(result).toMatchObject({ outcome: 'applied', unfiltered: false });
		} finally {
			delete process.env.GIT_ICASE_PATHSPECS;
		}
	});

	it('ignores an inherited GIT_LITERAL_PATHSPECS, in any spelling Git takes as true', async () => {
		write('a.txt', 'mine\n');
		write('b.txt', 'other\n');
		const { commit } = await stash('one', ['a.txt', 'b.txt']);
		process.env.GIT_LITERAL_PATHSPECS = '2';
		try {
			const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
			expect(result).toMatchObject({ outcome: 'applied', unfiltered: false });
			expect(read('a.txt')).toBe('mine\n');
		} finally {
			delete process.env.GIT_LITERAL_PATHSPECS;
		}
	});

	it('filters the stash without a configured Git identity', async () => {
		write('a.txt', 'mine\n');
		write('b.txt', 'other\n');
		const { commit } = await stash('one', ['a.txt', 'b.txt']);
		git('config', '--unset', 'user.name');
		git('config', '--unset', 'user.email');
		git('config', 'user.useConfigOnly', 'true');
		const saved = { ...process.env };
		process.env.GIT_CONFIG_GLOBAL = '/dev/null';
		process.env.GIT_CONFIG_NOSYSTEM = '1';
		for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
			delete process.env[k];
		}
		try {
			const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
			expect(result).toMatchObject({ outcome: 'applied', unfiltered: false });
			expect(read('b.txt')).toBe('b\n');
		} finally {
			process.env = saved;
		}
	});

	it('refuses, changing nothing, when a file is where a stashed untracked file needs a directory', async () => {
		write('a.txt', 'mine\n');
		fs.mkdirSync(path.join(repo, 'dir'));
		write('dir/new.txt', 'stashed\n');
		const { commit } = await stash('one', ['a.txt', 'dir/new.txt'], true);
		write('dir', 'a file\n');
		const result = await applyStashedChangelist(commit, ['a.txt', 'dir/new.txt'], ['dir/new.txt'], repo);
		expect(result).toMatchObject({ outcome: 'failed', message: expect.stringContaining('dir/new.txt') });
		expect(read('a.txt')).toBe('a\n');
	});

	it('restores an untracked file where the stash deletes the tracked file in its way', async () => {
		git('rm', '-q', 'a.txt');
		fs.mkdirSync(path.join(repo, 'a.txt'));
		write('a.txt/child', 'new\n');
		const { commit } = await stash('one', ['a.txt', 'a.txt/child'], true);
		expect(read('a.txt')).toBe('a\n');
		const result = await applyStashedChangelist(commit, ['a.txt', 'a.txt/child'], ['a.txt/child'], repo);
		expect(result.outcome).toBe('applied');
		expect(read('a.txt/child')).toBe('new\n');
	});

	it('restores an untracked file where the stash deletes the directory in its way', async () => {
		fs.mkdirSync(path.join(repo, 'dir'));
		write('dir/child', 'x\n');
		git('add', 'dir/child');
		git('commit', '-q', '-m', 'dir');
		git('rm', '-q', 'dir/child');
		write('dir', 'now a file\n');
		// A path-limited stash cannot take this; a whole one can
		git('stash', 'push', '-q', '-u', '-m', 'git-cl-stash:one:t');
		const commit = git('rev-parse', 'stash@{0}').trim();
		const result = await applyStashedChangelist(commit, ['dir/child', 'dir'], ['dir'], repo);
		expect(result.outcome).toBe('applied');
		expect(read('dir')).toBe('now a file\n');
		const status = await getGitStatus(repo);
		expect(status.get('dir/child')).toBe('D ');
		expect(status.get('dir')).toBe('??');
	});

	it('refuses, changing nothing, when an empty directory is in the way of a stashed untracked file', async () => {
		write('a.txt', 'mine\n');
		write('u.txt', 'stashed\n');
		const { commit } = await stash('one', ['a.txt', 'u.txt'], true);
		fs.mkdirSync(path.join(repo, 'u.txt'));
		const result = await applyStashedChangelist(commit, ['a.txt', 'u.txt'], ['u.txt'], repo);
		expect(result).toMatchObject({ outcome: 'failed', message: expect.stringContaining('u.txt') });
		expect(read('a.txt')).toBe('a\n');
	});

	it('refuses, changing nothing, when a file is in the way of a stashed untracked file', async () => {
		write('a.txt', 'mine\n');
		write('u.txt', 'stashed\n');
		const { commit } = await stash('one', ['a.txt', 'u.txt'], true);
		write('u.txt', 'in the way\n');
		const result = await applyStashedChangelist(commit, ['a.txt', 'u.txt'], ['u.txt'], repo);
		expect(result).toMatchObject({ outcome: 'failed', message: expect.stringContaining('u.txt') });
		expect(read('a.txt')).toBe('a\n');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('refuses, keeping it, a stash with no changes to the given files', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		const result = await applyStashedChangelist(commit, ['b.txt'], [], repo);
		expect(result.outcome).toBe('failed');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});

	it('leaves the stash for the caller to drop with drop: false', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo, { drop: false });
		expect(result).toMatchObject({ outcome: 'applied', dropFailed: false });
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
		expect(await dropStashCommit(commit, repo)).toBe(true);
		expect(git('stash', 'list')).toBe('');
		expect(await dropStashCommit(commit, repo)).toBe(false);
	});

	it('drops its own stash even after another stash was pushed on top', async () => {
		write('a.txt', 'mine\n');
		const { commit } = await stash('one', ['a.txt']);
		write('b.txt', 'someone else\n');
		git('stash', 'push', '-q', '-m', 'unrelated', '--', 'b.txt');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', dropFailed: false });
		expect(git('stash', 'list')).toMatch(/^stash@\{0\}: On main: unrelated\n$/);
	});

	it('keeps changes already staged when a forced unstash merges into the file', async () => {
		write('a.txt', '1\n2\n3\n4\n5\n6\n7\n');
		git('commit', '-q', '-am', 'lines');
		write('a.txt', '1\n2\n3\n4\n5\n6\nstash\n');
		git('add', 'a.txt');
		const { commit } = await stash('one', ['a.txt']);
		write('a.txt', 'user\n2\n3\n4\n5\n6\n7\n');
		git('add', 'a.txt');

		const result = await applyStashedChangelist(commit, ['a.txt'], [], repo);
		expect(result).toMatchObject({ outcome: 'applied', notRestored: ['a.txt'] });
		expect(git('show', ':a.txt')).toBe('user\n2\n3\n4\n5\n6\n7\n');
		expect(read('a.txt')).toBe('user\n2\n3\n4\n5\n6\nstash\n');
	});

	it('fails without changing anything when the stash cannot be applied, even if a file is named CONFLICT', async () => {
		write('CONFLICT.txt', 'new\n');
		const { commit } = await stash('one', ['CONFLICT.txt'], true);
		write('CONFLICT.txt', 'in the way\n');

		const result = await applyStashedChangelist(commit, ['CONFLICT.txt'], ['CONFLICT.txt'], repo);
		expect(result.outcome).toBe('failed');
		expect(read('CONFLICT.txt')).toBe('in the way\n');
		expect(git('stash', 'list')).toContain('git-cl-stash:one:');
	});
});
