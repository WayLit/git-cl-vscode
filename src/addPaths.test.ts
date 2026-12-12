/**
 * The checks of `git cl add` (cl_add): directories and submodules are
 * refused, and with core.ignorecase the spelling Git knows is stored.
 * Runs against real temporary repositories; where git-cl is installed, each
 * scenario also runs through the real `git cl add` and the stored
 * changelists are compared (the cases of git-cl's tests/test_directories.py,
 * test_submodules.py, test_symlinks.py and test_ignorecase.py).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChangelistStore } from './changelistStore';
import { checkPathsToAdd, describeRefusals, directoryHint, findSubmodule, matchCase, pathsToAdd, readRepoFacts } from './addPaths';

function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(repo: string, file: string, content = 'x'): void {
	fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
	fs.writeFileSync(path.join(repo, file), content);
}

function newRepo(): string {
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-add-')));
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.name', 'Test');
	git(repo, 'config', 'user.email', 'test@example.com');
	git(repo, 'config', 'commit.gpgsign', 'false');
	return repo;
}

function commitAll(repo: string, message = 'commit'): void {
	git(repo, 'add', '.');
	git(repo, 'commit', '-q', '-m', message);
}

/** The extension's Add to Changelist, without the UI. Returns the refused paths. */
async function extensionAdd(repo: string, name: string, files: string[]): Promise<string[]> {
	const store = new ChangelistStore(repo);
	store.load();
	const { files: ok, refused } = pathsToAdd(await readRepoFacts(repo), files, store.getAll());
	if (ok.length > 0) {
		store.addFiles(name, ok);
		store.save();
	}
	return refused.map(r => r.path);
}

function readCl(repo: string): unknown {
	const file = path.join(repo, '.git', 'cl.json');
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
}

/** Whether the temporary directory tells `a` and `A` apart (not on the default macOS or Windows volumes). */
const CASE_SENSITIVE_FS = (() => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-case-'));
	try {
		fs.writeFileSync(path.join(dir, 'a'), '');
		return !fs.existsSync(path.join(dir, 'A'));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
})();

/** Whether symlinks can be created here (not on Windows without the privilege). */
const SYMLINKS = (() => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-link-'));
	try {
		fs.symlinkSync('x', path.join(dir, 'l'));
		return true;
	} catch {
		return false;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
})();

const repos: string[] = [];
function track(repo: string): string {
	repos.push(repo);
	return repo;
}
afterEach(() => {
	for (const r of repos.splice(0)) {
		fs.rmSync(r, { recursive: true, force: true });
	}
});

describe('matchCase', () => {
	let repo: string;
	beforeEach(() => {
		repo = track(newRepo());
		write(repo, 'Docs/Guide.md');
		write(repo, 'Docs/guide.MD');
		write(repo, 'README.md');
	});

	it('keeps a path that is known as typed', () => {
		expect(matchCase('README.md', ['README.md', 'readme.md'], repo)).toBe('README.md');
	});

	it('takes the one known spelling', () => {
		expect(matchCase('readme.md', ['README.md'], repo)).toBe('README.md');
	});

	it('folds case like Python casefold for the letters that differ from upper-casing', () => {
		expect(matchCase('I.txt', ['\u0131.txt'], repo)).toBe('I.txt'); // dotless i is not I
		expect(matchCase('\u039c.txt', ['\u00b5.txt'], repo)).toBe('\u00b5.txt'); // micro sign and Greek capital mu
		expect(matchCase('STRASSE.txt', ['stra\u00dfe.txt'], repo)).toBe('stra\u00dfe.txt');
	});

	it('leaves a path with several known spellings as given', () => {
		expect(matchCase('readme.md', ['README.md', 'Readme.md'], repo)).toBe('readme.md');
	});

	it('matches each component against the directory listing', () => {
		expect(matchCase('README.MD', [], repo)).toBe('README.md');
		expect(matchCase('docs/new.txt', [], repo)).toBe('docs/new.txt'); // a component that does not match leaves the whole path as given
	});

	it.skipIf(!CASE_SENSITIVE_FS)('leaves a component with several listing matches as given', () => {
		write(repo, 'a.txt');
		write(repo, 'A.txt');
		expect(matchCase('A.TXT', [], repo)).toBe('A.TXT');
	});

	it('leaves a path whose directory is missing as given', () => {
		expect(matchCase('nodir/x.txt', [], repo)).toBe('nodir/x.txt');
	});
});

describe('findSubmodule', () => {
	it('finds the submodule that is or contains a path', () => {
		expect(findSubmodule('libs/sub', ['libs/sub'])).toBe('libs/sub');
		expect(findSubmodule('libs/sub/a.txt', ['libs/sub'])).toBe('libs/sub');
		expect(findSubmodule('libs/subway/a.txt', ['libs/sub'])).toBeUndefined();
		expect(findSubmodule('libs', ['libs/sub'])).toBeUndefined();
	});
});

describe('directoryHint', () => {
	const status = new Map([['lib/a.txt', ' M'], ['lib/sub/n.txt', '??'], ['other.txt', ' M'], ['library.txt', ' M']]);

	it('lists the changed files under a directory only', () => {
		expect(directoryHint('lib', status)).toEqual(["Changed files under 'lib':", '  [ M] lib/a.txt', '  [??] lib/sub/n.txt']);
	});

	it('says when nothing changed', () => {
		expect(directoryHint('docs', status)).toEqual(["No changed files under 'docs'."]);
	});

	it('only gives the number beyond 10 files', () => {
		const many = new Map(Array.from({ length: 11 }, (_, i) => [`many/f${i}.txt`, '??'] as [string, string]));
		expect(directoryHint('many', many)[0]).toMatch(/^11 changed files under 'many'/);
		expect(directoryHint('many', many)).toHaveLength(1);
	});

	it('takes every file for the repository root', () => {
		expect(directoryHint('.', status)).toHaveLength(5);
	});
});

describe('checkPathsToAdd', () => {
	let repo: string;
	const ctx = (extra: Partial<Parameters<typeof checkPathsToAdd>[1]> = {}) =>
		({ gitRoot: repo, status: new Map<string, string>(), submodules: [], known: null, ...extra });

	beforeEach(() => {
		repo = track(newRepo());
		write(repo, 'lib/old.txt');
		write(repo, 'readme.txt');
	});

	/** Symlinks the symlink tests use; they are skipped where these cannot be created */
	const linkUp = (): void => {
		fs.symlinkSync('lib', path.join(repo, 'liblink'), 'dir');
		fs.symlinkSync(path.parse(repo).root, path.join(repo, 'outside'), 'dir');
	};

	it('refuses a directory and still takes the other paths', () => {
		const r = checkPathsToAdd(['readme.txt', 'lib'], ctx({ status: new Map([['lib/old.txt', ' M']]) }));
		expect(r.files).toEqual(['readme.txt']);
		expect(r.refused.map(x => x.path)).toEqual(['lib']);
		expect(r.refused[0].details).toContain('  [ M] lib/old.txt');
	});

	it('refuses the repository root as a directory', () => {
		expect(checkPathsToAdd([''], ctx()).refused[0].reason).toBe('a directory');
		expect(checkPathsToAdd(['.'], ctx()).refused[0].reason).toBe('a directory');
	});

	it.skipIf(!SYMLINKS)('adds a symlink to a directory as a file', () => {
		linkUp();
		expect(checkPathsToAdd(['liblink', 'outside'], ctx()).files).toEqual(['liblink', 'outside']);
	});

	it.skipIf(!SYMLINKS)('refuses a trailing slash on a symlink to a directory', () => {
		linkUp();
		const r = checkPathsToAdd(['liblink/'], ctx({ status: new Map([['lib/old.txt', ' M']]) }));
		expect(r.files).toEqual([]);
		expect(r.refused[0].reason).toBe('a symlink to a directory');
		expect(r.refused[0].details).toContain("To add the symlink itself, use 'liblink'.");
		expect(r.refused[0].details).toContain('  [ M] lib/old.txt');
	});

	it.skipIf(!SYMLINKS)('says when the target of the symlink is outside the repository', () => {
		linkUp();
		const r = checkPathsToAdd(['outside/'], ctx());
		expect(r.refused[0].details).toContain('Its target is outside the repository.');
	});

	it.skipIf(!SYMLINKS)('stores a path through a symlinked directory under the real directory', () => {
		linkUp();
		expect(checkPathsToAdd(['liblink/old.txt'], ctx()).files).toEqual(['lib/old.txt']);
	});

	it('refuses a submodule and a path inside one', () => {
		write(repo, 'sub/inner.txt');
		const r = checkPathsToAdd(['sub', 'sub/inner.txt', 'readme.txt'], ctx({ submodules: ['sub'] }));
		expect(r.files).toEqual(['readme.txt']);
		expect(r.refused.map(x => x.reason)).toEqual(['a submodule', 'inside the submodule sub']);
	});

	it('accepts an entry already stored when asked to keep stored entries (a move, not a new path)', () => {
		const r = checkPathsToAdd(['lib', 'a$b.txt'], ctx({ stored: new Set(['lib', 'a$b.txt']) }));
		expect(r.files).toEqual(['lib', 'a$b.txt']);
		expect(r.refused).toEqual([]);
	});

	it.skipIf(!SYMLINKS)('keeps a path exactly as Git reports it, even where a directory became a symlink', () => {
		fs.symlinkSync('lib', path.join(repo, 'old'), 'dir');
		const status = new Map([['old/gone.txt', ' D']]);
		expect(checkPathsToAdd(['old/gone.txt'], ctx({ status })).files).toEqual(['old/gone.txt']);
		expect(checkPathsToAdd(['old/gone.txt'], ctx()).files).toEqual(['lib/gone.txt']);
	});

	it('quotes a submodule path in the staging hint', () => {
		const r = checkPathsToAdd(['my lib'], ctx({ submodules: ['my lib'] }));
		expect(r.refused[0].details).toContain("To record its new commit, stage it with Git: git add -- 'my lib'");
	});

	it('refuses paths outside the repository and unsafe ones', () => {
		const r = checkPathsToAdd(['../x.txt', 'a;b.txt', '/etc/passwd', 'readme.txt'], ctx());
		expect(r.files).toEqual(['readme.txt']);
		expect(r.refused).toHaveLength(3);
	});

	it('stores the spelling Git knows with core.ignorecase', () => {
		expect(checkPathsToAdd(['README.TXT', 'LIB/OLD.TXT'], ctx({ known: ['readme.txt'] })).files).toEqual(['readme.txt', 'lib/old.txt']);
	});

	it('stores paths as given without core.ignorecase', () => {
		expect(checkPathsToAdd(['README.TXT'], ctx()).files).toEqual(['README.TXT']);
	});

	it('describes refusals for a notification and the output channel', () => {
		const { summary, log } = describeRefusals([{ path: 'lib', reason: 'a directory', details: ["'lib' is a directory.", 'more'] }]);
		expect(summary).toBe('git-cl: Not added: lib (a directory). See the git-cl output for details.');
		expect(log).toEqual(["git-cl: Not added: 'lib' is a directory.", 'git-cl:   more']);
	});
});

// ---- Against git-cl ---------------------------------------------------

function hasGitCl(): boolean {
	return spawnSync('git-cl', ['--version'], { encoding: 'utf-8' }).status === 0;
}

function gitClAdd(repo: string, name: string, files: string[]): { status: number; stderr: string } {
	const r = spawnSync('git-cl', ['add', name, ...files], { cwd: repo, encoding: 'utf-8' });
	return { status: r.status ?? -1, stderr: r.stderr };
}

interface Scenario {
	name: string;
	setup: (repo: string) => void;
	/** Needs a file system that tells a.txt and A.txt apart */
	caseSensitiveFs?: boolean;
	/** Needs symlinks */
	symlinks?: boolean;
	/** `git cl add <changelist> <paths...>`, one command each */
	commands: [string, ...string[]][];
}

const linkSetup = (repo: string): void => {
	write(repo, 'real.txt');
	write(repo, 'other.txt');
	write(repo, 'dir/inner.txt');
	fs.symlinkSync('real.txt', path.join(repo, 'link.txt'));
	fs.symlinkSync('dir', path.join(repo, 'linkdir'), 'dir');
	fs.symlinkSync(path.parse(repo).root, path.join(repo, 'outside'), 'dir');
	commitAll(repo, 'initial');
	fs.symlinkSync('missing', path.join(repo, 'dangling'));
	write(repo, 'dir/inner.txt', 'changed');
};

const scenarios: Scenario[] = [
	{
		name: 'test_directories: a directory is refused, other paths still added, then the files by name',
		setup: repo => {
			write(repo, 'lib/old.txt', 'one');
			write(repo, 'lib/sub/keep.txt', 'keep');
			write(repo, 'readme.txt', 'readme');
			commitAll(repo, 'initial');
			write(repo, 'lib/old.txt', 'two');
			write(repo, 'lib/sub/new.txt', 'new');
			write(repo, 'readme.txt', 'readme changed');
		},
		commands: [
			['feature', 'lib'],
			['feature', 'readme.txt', 'lib'],
			['feature', 'lib/old.txt', 'lib/sub/new.txt'],
			['feature', 'lib/sub/'],
			['other', '.'],
			['other', 'lib/', 'lib/sub'],
		],
	},
	{
		name: 'test_directories: a directory without changes, and an empty untracked directory',
		setup: repo => {
			write(repo, 'docs/guide.txt');
			commitAll(repo, 'docs');
			fs.mkdirSync(path.join(repo, 'emptydir'));
		},
		commands: [['other', 'docs'], ['other', 'emptydir'], ['other', 'docs/guide.txt']],
	},
	{
		name: 'test_directories: more than 10 changed files',
		setup: repo => {
			write(repo, 'keep.txt');
			commitAll(repo, 'init');
			for (let i = 0; i < 11; i++) {
				write(repo, `many/file${String(i).padStart(2, '0')}.txt`, String(i));
			}
		},
		commands: [['other', 'many']],
	},
	{
		name: 'test_submodules: a submodule and a path inside it are refused',
		setup: repo => {
			write(repo, 'main.txt', 'main');
			git(repo, 'add', 'main.txt');
			git(repo, 'commit', '-q', '-m', 'main');
			const sub = path.join(repo, 'sub');
			fs.mkdirSync(sub);
			git(sub, 'init', '-q', '-b', 'main');
			git(sub, 'config', 'user.name', 'Test');
			git(sub, 'config', 'user.email', 'test@example.com');
			git(sub, 'config', 'commit.gpgsign', 'false');
			write(sub, 'inner.txt', 'inner');
			git(sub, 'add', 'inner.txt');
			git(sub, 'commit', '-q', '-m', 'inner');
			git(repo, 'add', 'sub');
			git(repo, 'commit', '-q', '-m', 'Add submodule');
			write(repo, 'main.txt', 'main changed');
			write(sub, 'inner.txt', 'inner changed');
		},
		commands: [
			['feature', 'sub'],
			['feature', 'sub/inner.txt'],
			['feature', 'sub/'],
			['feature', 'main.txt', 'sub', 'sub/inner.txt'],
			['feature', './sub/../sub/inner.txt'],
		],
	},
	{
		name: 'test_symlinks: symlinks are single files; trailing slash refused; path through a symlinked directory',
		symlinks: true,
		setup: linkSetup,
		commands: [
			['feature', 'link.txt'],
			['special', 'linkdir'],
			['special', 'outside'],
			['special', 'dangling'],
			['slash', 'linkdir/'],
			['slash', 'outside/'],
			['via', 'linkdir/inner.txt'],
			['via', 'link.txt/'],
		],
	},
	{
		name: 'test_ignorecase: paths typed in another case (core.ignorecase true)',
		setup: repo => {
			write(repo, 'README.md', 'readme');
			write(repo, 'Docs/Guide.md', 'guide');
			commitAll(repo, 'Add docs');
			write(repo, 'README.md', 'readme changed');
			write(repo, 'Docs/Guide.md', 'guide changed');
			write(repo, 'New.txt', 'new');
			git(repo, 'config', 'core.ignorecase', 'true');
		},
		commands: [
			['docs', 'readme.md', 'docs/guide.md', 'new.txt'],
			['docs', 'README.MD'],
			['more', 'DOCS/GUIDE.MD'],
			['more', 'Docs', 'docs'],
		],
	},
	{
		name: 'test_ignorecase: ambiguous spellings and unknown paths are stored as given',
		caseSensitiveFs: true,
		setup: repo => {
			write(repo, 'a.txt', 'lower');
			write(repo, 'A.txt', 'upper');
			write(repo, 'Dir/x.txt', 'x');
			write(repo, 'dir/y.txt', 'y');
			commitAll(repo, 'init');
			write(repo, 'a.txt', 'lower changed');
			write(repo, 'A.txt', 'upper changed');
			write(repo, 'Dir/x.txt', 'x changed');
			git(repo, 'config', 'core.ignorecase', 'true');
		},
		commands: [
			['one', 'A.TXT'],
			['one', 'a.txt'],
			['one', 'DIR/X.TXT'],
			['one', 'DIR/y.txt'],
			['one', 'nothing/Here.txt'],
		],
	},
	{
		name: 'test_ignorecase: a stored entry and a status path set the spelling; core.ignorecase false stores as typed',
		setup: repo => {
			write(repo, 'seed.txt');
			commitAll(repo, 'init');
			write(repo, 'Fresh.TXT', 'new');
			git(repo, 'config', 'core.ignorecase', 'true');
		},
		commands: [['x', 'fresh.txt'], ['x', 'FRESH.txt'], ['y', 'SEED.TXT']],
	},
	{
		name: 'core.ignorecase false: paths are stored as typed',
		setup: repo => {
			write(repo, 'README.md', 'readme');
			commitAll(repo, 'init');
			write(repo, 'README.md', 'changed');
			git(repo, 'config', 'core.ignorecase', 'false');
		},
		commands: [['other', 'readme.md'], ['other', 'README.md']],
	},
	{
		name: 'invalid paths: outside the repository, unsafe characters',
		setup: repo => {
			write(repo, 'a.txt');
			commitAll(repo, 'init');
			write(repo, 'a.txt', 'changed');
		},
		commands: [['x', 'a.txt', '../elsewhere.txt'], ['x', 'a;b.txt', 'a.txt']],
	},
];

describe.skipIf(!hasGitCl())('same result as git-cl add', () => {
	for (const scenario of scenarios) {
		it.skipIf((scenario.caseSensitiveFs && !CASE_SENSITIVE_FS) || (scenario.symlinks && !SYMLINKS))(scenario.name, async () => {
			const upstream = track(newRepo());
			const ours = track(newRepo());
			scenario.setup(upstream);
			scenario.setup(ours);

			for (const [name, ...files] of scenario.commands) {
				const label = `add ${name} ${files.join(' ')}`;
				const expected = gitClAdd(upstream, name, files);
				const refused = await extensionAdd(ours, name, files);
				expect(readCl(ours), label).toEqual(readCl(upstream));
				// git-cl exits with 1 when it refused a path
				expect(refused.length > 0 ? 1 : 0, `${label}: refusal`).toBe(expected.status);
				// The directory hint lists the same changed files
				const listed = (text: string): string[] => [...text.matchAll(/\[(..)\] (\S+)/g)].map(m => `${m[1]} ${m[2]}`).sort();
				if (refused.length > 0) {
					const store = new ChangelistStore(ours);
					store.load();
					const { refused: details } = pathsToAdd(await readRepoFacts(ours), files, store.getAll());
					expect(listed(details.flatMap(d => d.details).join('\n')), `${label}: hint`).toEqual(listed(expected.stderr));
				}
			}
		}, 30000);
	}
});
