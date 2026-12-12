import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChangelistStore, checkNewPath, findStaleEntries, validateChangelistName, sanitizeFilePath } from './changelistStore';
import { MetadataLoadError } from './metadataFile';

// ── validateChangelistName ──────────────────────────────────────────────────

describe('validateChangelistName', () => {
	it('accepts valid names', () => {
		expect(validateChangelistName('my-feature')).toBeNull();
		expect(validateChangelistName('bugfix_123')).toBeNull();
		expect(validateChangelistName('v1.0.0')).toBeNull();
		expect(validateChangelistName('a')).toBeNull();
		expect(validateChangelistName('A-Z_0.9')).toBeNull();
	});

	it('rejects empty name', () => {
		expect(validateChangelistName('')).toBe('Changelist name cannot be empty');
	});

	it('rejects name exceeding max length', () => {
		const longName = 'a'.repeat(101);
		expect(validateChangelistName(longName)).toContain('at most 100 characters');
	});

	it('accepts name at max length', () => {
		const exactName = 'a'.repeat(100);
		expect(validateChangelistName(exactName)).toBeNull();
	});

	it('rejects names with spaces', () => {
		expect(validateChangelistName('my feature')).toContain('alphanumeric');
	});

	it('rejects names with special characters', () => {
		expect(validateChangelistName('feat/branch')).toContain('alphanumeric');
		expect(validateChangelistName('feat@2')).toContain('alphanumeric');
		expect(validateChangelistName('a b')).toContain('alphanumeric');
		expect(validateChangelistName('foo!bar')).toContain('alphanumeric');
		expect(validateChangelistName('a~b')).toContain('alphanumeric');
	});

	it('rejects git reserved words', () => {
		expect(validateChangelistName('HEAD')).toContain('reserved git name');
		expect(validateChangelistName('FETCH_HEAD')).toContain('reserved git name');
		expect(validateChangelistName('ORIG_HEAD')).toContain('reserved git name');
		expect(validateChangelistName('MERGE_HEAD')).toContain('reserved git name');
		expect(validateChangelistName('CHERRY_PICK_HEAD')).toContain('reserved git name');
		expect(validateChangelistName('index')).toContain('reserved git name');
	});

	it('accepts the names git-cl accepts', () => {
		for (const name of ['stash', 'refs', 'objects', 'packed-refs', 'REVERT_HEAD', 'BISECT_HEAD']) {
			expect(validateChangelistName(name)).toBeNull();
		}
	});

	it('accepts names similar to but not exactly reserved words', () => {
		expect(validateChangelistName('head')).toBeNull(); // case-sensitive
		expect(validateChangelistName('HEAD2')).toBeNull();
		expect(validateChangelistName('my-stash')).toBeNull();
	});

	it('rejects dots-only names', () => {
		expect(validateChangelistName('.')).toContain('only dots');
		expect(validateChangelistName('..')).toContain('only dots');
		expect(validateChangelistName('...')).toContain('only dots');
	});

	it('accepts dot-prefixed (hidden-style) names', () => {
		expect(validateChangelistName('.hidden')).toBeNull();
		expect(validateChangelistName('.config')).toBeNull();
	});

	it('does not reserve common branch names', () => {
		expect(validateChangelistName('main')).toBeNull();
		expect(validateChangelistName('master')).toBeNull();
		expect(validateChangelistName('status')).toBeNull();
		expect(validateChangelistName('add')).toBeNull();
	});

	it('rejects additional special characters', () => {
		expect(validateChangelistName('a^b')).toContain('alphanumeric');
		expect(validateChangelistName('a*b')).toContain('alphanumeric');
		expect(validateChangelistName('a:b')).toContain('alphanumeric');
	});

	it('rejects very long names (200 chars)', () => {
		const longName = 'a'.repeat(200);
		expect(validateChangelistName(longName)).toContain('at most 100 characters');
	});

	it('accepts moderate-length names (50 chars)', () => {
		const name = 'a'.repeat(50);
		expect(validateChangelistName(name)).toBeNull();
	});
});

// ── sanitizeFilePath ────────────────────────────────────────────────────────

describe('sanitizeFilePath', () => {
	const gitRoot = '/home/user/project';

	it('accepts names that merely start with two dots', () => {
		expect(sanitizeFilePath('..config', '/repo')).toBe('..config');
		expect(sanitizeFilePath('dir/..env', '/repo')).toBe('dir/..env');
		expect(() => sanitizeFilePath('../x', '/repo')).toThrow(/traversal/);
	});

	it('accepts valid relative paths', () => {
		expect(sanitizeFilePath('src/main.ts', gitRoot)).toBe('src/main.ts');
		expect(sanitizeFilePath('README.md', gitRoot)).toBe('README.md');
		expect(sanitizeFilePath('a/b/c/d.txt', gitRoot)).toBe('a/b/c/d.txt');
	});

	it('rejects empty path', () => {
		expect(() => sanitizeFilePath('', gitRoot)).toThrow('cannot be empty');
	});

	it('rejects absolute paths', () => {
		expect(() => sanitizeFilePath('/etc/passwd', gitRoot)).toThrow('Absolute paths');
	});

	it('rejects path traversal', () => {
		expect(() => sanitizeFilePath('../outside', gitRoot)).toThrow('traversal');
		expect(() => sanitizeFilePath('foo/../../outside', gitRoot)).toThrow('traversal');
	});

	it('rejects a NUL, but accepts other characters git-cl may have stored', () => {
		expect(() => sanitizeFilePath('file\x00name', gitRoot)).toThrow('Unsafe characters');
		expect(sanitizeFilePath('file\x01name\ttab', gitRoot)).toBe('file\x01name\ttab');
	});

	it('checkNewPath refuses exactly the characters git-cl refuses', () => {
		for (const bad of ['a;b', 'a|b', 'a&b', 'a`b', 'a$b', 'a\nb', 'a\rb']) {
			expect(() => checkNewPath(bad)).toThrow('Unsafe characters');
		}
		for (const ok of ['a\tb', 'clear\x1b[2J', 'say "hi".txt', '[ab].txt', ':note.txt', 'back\\slash']) {
			expect(() => checkNewPath(ok)).not.toThrow();
		}
	});

	it('normalizes path separators to forward slashes', () => {
		// On Linux, path.sep is '/', so this is already normalized
		expect(sanitizeFilePath('src/file.ts', gitRoot)).toBe('src/file.ts');
	});

	it('handles non-canonical gitRoot (trailing slash)', () => {
		expect(sanitizeFilePath('src/file.ts', '/home/user/project/')).toBe('src/file.ts');
	});

	it('handles non-canonical gitRoot (dot component)', () => {
		expect(sanitizeFilePath('src/file.ts', '/home/user/./project')).toBe('src/file.ts');
	});

	it('handles non-canonical gitRoot (double slash)', () => {
		expect(sanitizeFilePath('src/file.ts', '/home/user//project')).toBe('src/file.ts');
	});
});

// ── ChangelistStore ─────────────────────────────────────────────────────────

describe('ChangelistStore', () => {
	let tmpDir: string;
	let gitDir: string;
	let store: ChangelistStore;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-test-'));
		gitDir = path.join(tmpDir, '.git');
		fs.mkdirSync(gitDir);
		store = new ChangelistStore(tmpDir);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	describe('load', () => {
		it('loads empty data when file does not exist', () => {
			store.load();
			expect(store.getAll()).toEqual({});
			expect(store.getNames()).toEqual([]);
		});

		it('loads valid cl.json', () => {
			const data = { feature: ['src/a.ts', 'src/b.ts'], bugfix: ['fix.ts'] };
			fs.writeFileSync(path.join(gitDir, 'cl.json'), JSON.stringify(data));
			store.load();
			expect(store.getAll()).toEqual(data);
			expect(store.getNames()).toEqual(['feature', 'bugfix']);
		});

		it('treats an empty file as no changelists', () => {
			fs.writeFileSync(path.join(gitDir, 'cl.json'), '  \n');
			store.load();
			expect(store.getAll()).toEqual({});
		});

		// Like git-cl 1.6.4+: a damaged file stops instead of being read as empty and overwritten
		it.each([
			['malformed JSON', 'not json!', /not valid JSON/],
			['an array', '["a","b"]', /expected an object/],
			['null', 'null', /expected an object/],
			['a non-list value', JSON.stringify({ valid: ['a.ts'], invalid: 'not-array' }), /'invalid' is not a list/],
			['a non-string path', JSON.stringify({ mixed: [1, 'b.ts'] }), /'mixed' is not a list/],
		])('refuses %s and never overwrites the file', (_label, content, problem) => {
			const file = path.join(gitDir, 'cl.json');
			fs.writeFileSync(file, content);
			expect(() => store.load()).toThrow(MetadataLoadError);
			expect(() => store.load()).toThrow(problem);
			expect(store.getAll()).toEqual({});
			store.addFiles('feature', ['src/a.ts']);
			expect(() => store.save()).toThrow(/Refusing to overwrite/);
			expect(fs.readFileSync(file, 'utf-8')).toBe(content);
		});

		it('allows saving again once the file loads', () => {
			const file = path.join(gitDir, 'cl.json');
			fs.writeFileSync(file, 'not json!');
			expect(() => store.load()).toThrow(MetadataLoadError);
			fs.writeFileSync(file, '{}');
			store.load();
			store.addFiles('feature', ['src/a.ts']);
			store.save();
			expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ feature: ['src/a.ts'] });
		});
	});

	describe('addFiles without name validation', () => {
		it('restores a changelist whose name older versions accepted', () => {
			expect(() => store.addFiles('index', ['a.ts'])).toThrow(/reserved/);
			store.addFiles('index', ['a.ts'], undefined, { validateName: false });
			expect(store.getFiles('index')).toEqual(['a.ts']);
		});
	});

	describe('findStaleEntries with unusual names', () => {
		it('reports stale entries of a changelist named __proto__', () => {
			const lists = JSON.parse('{"__proto__": ["clean.ts"]}');
			expect(Object.entries(findStaleEntries(lists, new Map(), () => false))).toEqual([['__proto__', ['clean.ts']]]);
		});
	});

	describe('moveChangelist', () => {
		it('renames a changelist and keeps its place in the list', () => {
			store.addFiles('a', ['a.ts']);
			store.addFiles('b', ['b.ts']);
			store.addFiles('c', ['c.ts']);
			expect(store.moveChangelist('b', 'renamed')).toBe('renamed');
			expect(store.getNames()).toEqual(['a', 'renamed', 'c']);
			expect(store.getFiles('renamed')).toEqual(['b.ts']);
		});

		it('merges into an existing changelist and deletes the source', () => {
			store.addFiles('src', ['a.ts', 'b.ts']);
			store.addFiles('dst', ['c.ts']);
			expect(store.moveChangelist('src', 'dst')).toBe('merged');
			expect(store.getNames()).toEqual(['dst']);
			expect(store.getFiles('dst')).toEqual(['c.ts', 'a.ts', 'b.ts']);
		});

		it('treats names like constructor and __proto__ as ordinary names', () => {
			store.addFiles('a', ['a.ts']);
			expect(store.moveChangelist('a', 'constructor')).toBe('renamed');
			expect(store.getFiles('toString')).toEqual([]);
			store.addFiles('__proto__', ['b.ts']);
			expect(store.getNames()).toEqual(['constructor', '__proto__']);
			store.save();
			const reloaded = new ChangelistStore(tmpDir);
			reloaded.load();
			expect(reloaded.getFiles('__proto__')).toEqual(['b.ts']);
			expect(reloaded.getFiles('constructor')).toEqual(['a.ts']);
		});

		it('refuses stashed changelists as source or target', () => {
			store.addFiles('active', ['a.ts']);
			expect(() => store.moveChangelist('stashed', 'x', new Set(['stashed']))).toThrow(/stashed/);
			expect(() => store.moveChangelist('active', 'stashed', new Set(['stashed']))).toThrow(/stashed/);
			expect(store.getFiles('active')).toEqual(['a.ts']);
		});

		it('refuses an unknown source, the same name, or an invalid target', () => {
			store.addFiles('a', ['a.ts']);
			expect(() => store.moveChangelist('missing', 'x')).toThrow(/not found/);
			expect(() => store.moveChangelist('a', 'a')).toThrow(/both/);
			expect(() => store.moveChangelist('a', 'bad name')).toThrow();
			expect(() => store.moveChangelist('a', 'HEAD')).toThrow(/reserved/);
		});
	});

	describe('save', () => {
		it('saves changelists to disk', () => {
			store.addFiles('feature', ['src/a.ts']);
			store.save();
			const raw = fs.readFileSync(path.join(gitDir, 'cl.json'), 'utf-8');
			const parsed = JSON.parse(raw);
			expect(parsed).toEqual({ feature: ['src/a.ts'] });
		});

		it('omits empty changelists on save', () => {
			store.createChangelist('empty');
			store.addFiles('filled', ['src/a.ts']);
			store.save();
			const raw = fs.readFileSync(path.join(gitDir, 'cl.json'), 'utf-8');
			const parsed = JSON.parse(raw);
			expect(parsed).toEqual({ filled: ['src/a.ts'] });
			expect(parsed.empty).toBeUndefined();
		});

		it('creates parent directory if it does not exist', () => {
			// Remove .git dir
			fs.rmSync(gitDir, { recursive: true });
			store.addFiles('test', ['a.ts']);
			store.save();
			expect(fs.existsSync(path.join(gitDir, 'cl.json'))).toBe(true);
		});
	});

	describe('addFiles', () => {
		it('keeps the place of a file already in the target changelist, as git-cl does', () => {
			store.addFiles('feature', ['src/a.ts', 'src/b.ts']);
			store.addFiles('feature', ['src/a.ts']);
			expect(store.getFiles('feature')).toEqual(['src/a.ts', 'src/b.ts']);
		});

		it('adds files to a new changelist', () => {
			store.addFiles('feature', ['src/a.ts', 'src/b.ts']);
			expect(store.getFiles('feature')).toEqual(['src/a.ts', 'src/b.ts']);
		});

		it('adds files to an existing changelist', () => {
			store.addFiles('feature', ['src/a.ts']);
			store.addFiles('feature', ['src/b.ts']);
			expect(store.getFiles('feature')).toEqual(['src/a.ts', 'src/b.ts']);
		});

		it('does not duplicate files already in the changelist', () => {
			store.addFiles('feature', ['src/a.ts']);
			store.addFiles('feature', ['src/a.ts']);
			expect(store.getFiles('feature')).toEqual(['src/a.ts']);
		});

		it('moves files from one changelist to another (single-ownership)', () => {
			store.addFiles('cl-a', ['src/shared.ts']);
			store.addFiles('cl-b', ['src/shared.ts']);
			expect(store.getFiles('cl-a')).toEqual([]);
			expect(store.getFiles('cl-b')).toEqual(['src/shared.ts']);
		});

		it('rejects invalid changelist name', () => {
			expect(() => store.addFiles('', ['a.ts'])).toThrow();
			expect(() => store.addFiles('HEAD', ['a.ts'])).toThrow('reserved');
			expect(() => store.addFiles('a b', ['a.ts'])).toThrow('alphanumeric');
		});

		it('rejects files with path traversal', () => {
			expect(() => store.addFiles('feat', ['../secret'])).toThrow('traversal');
		});

		it('rejects files in stashed changelists', () => {
			const stashStore = {
				getStashedFiles: () => new Set(['src/stashed.ts']),
			};
			expect(() =>
				store.addFiles('feat', ['src/stashed.ts'], stashStore)
			).toThrow('stashed changelists');
		});

		it('allows adding when stash store has no conflicts', () => {
			const stashStore = {
				getStashedFiles: () => new Set(['other-file.ts']),
			};
			store.addFiles('feat', ['src/a.ts'], stashStore);
			expect(store.getFiles('feat')).toEqual(['src/a.ts']);
		});

		it('refuses to add to the name of a stashed changelist, as git-cl does', () => {
			const stashStore = { getStashedFiles: () => new Set<string>(), getNames: () => ['parked'] };
			expect(() => store.addFiles('parked', ['src/a.ts'], stashStore)).toThrow('is stashed');
		});

		it('refuses new paths git-cl refuses, but keeps handling stored ones', () => {
			expect(() => store.addFiles('feat', ['a$b.txt'])).toThrow('Unsafe characters');
			// Restored by unstash from a record (checkPaths: false), then moved and removed
			store.addFiles('feat', ['a$b.txt', 'tab\there.txt'], undefined, { checkPaths: false });
			store.addFiles('other', ['a$b.txt']);
			expect(store.getFiles('other')).toEqual(['a$b.txt']);
			store.removeFiles('other', ['a$b.txt']);
			store.removeFiles('feat', ['tab\there.txt']);
			expect(store.getFiles('feat')).toEqual([]);
		});
	});

	describe('addFiles — edge cases from git-cl', () => {
		it('deduplicates files within a single add call', () => {
			store.addFiles('feat', ['src/a.ts', 'src/a.ts', 'src/a.ts']);
			expect(store.getFiles('feat')).toEqual(['src/a.ts']);
		});

		it('handles rapid reassignment across multiple changelists', () => {
			store.addFiles('cl-a', ['shared.ts']);
			expect(store.findChangelist('shared.ts')).toBe('cl-a');
			store.addFiles('cl-b', ['shared.ts']);
			expect(store.findChangelist('shared.ts')).toBe('cl-b');
			store.addFiles('cl-c', ['shared.ts']);
			expect(store.findChangelist('shared.ts')).toBe('cl-c');
			// Only the last changelist should have it
			expect(store.getFiles('cl-a')).toEqual([]);
			expect(store.getFiles('cl-b')).toEqual([]);
			expect(store.getFiles('cl-c')).toEqual(['shared.ts']);
		});
	});

	describe('removeFiles', () => {
		it('removes files from a changelist', () => {
			store.addFiles('feat', ['src/a.ts', 'src/b.ts']);
			store.removeFiles('feat', ['src/a.ts']);
			expect(store.getFiles('feat')).toEqual(['src/b.ts']);
		});

		it('does nothing for non-existent changelist', () => {
			store.removeFiles('nonexistent', ['src/a.ts']);
			// No throw
		});

		it('handles removing files that are not in the changelist', () => {
			store.addFiles('feat', ['src/a.ts']);
			store.removeFiles('feat', ['src/b.ts']);
			expect(store.getFiles('feat')).toEqual(['src/a.ts']);
		});
	});

	describe('createChangelist', () => {
		it('creates an empty changelist', () => {
			store.createChangelist('my-cl');
			expect(store.getNames()).toContain('my-cl');
			expect(store.getFiles('my-cl')).toEqual([]);
		});

		it('does not overwrite existing changelist', () => {
			store.addFiles('my-cl', ['a.ts']);
			store.createChangelist('my-cl');
			expect(store.getFiles('my-cl')).toEqual(['a.ts']);
		});

		it('rejects invalid names', () => {
			expect(() => store.createChangelist('HEAD')).toThrow('reserved');
		});
	});

	describe('deleteChangelist', () => {
		it('deletes a changelist and returns its files', () => {
			store.addFiles('feat', ['a.ts', 'b.ts']);
			const files = store.deleteChangelist('feat');
			expect(files).toEqual(['a.ts', 'b.ts']);
			expect(store.getNames()).not.toContain('feat');
		});

		it('returns empty array for non-existent changelist', () => {
			const files = store.deleteChangelist('nonexistent');
			expect(files).toEqual([]);
		});
	});

	describe('deleteAll', () => {
		it('removes all changelists', () => {
			store.addFiles('a', ['1.ts']);
			store.addFiles('b', ['2.ts']);
			store.deleteAll();
			expect(store.getAll()).toEqual({});
			expect(store.getNames()).toEqual([]);
		});

		it('results in empty state after multiple operations', () => {
			store.addFiles('feat1', ['a.ts', 'b.ts']);
			store.addFiles('feat2', ['c.ts']);
			store.addFiles('feat3', ['d.ts', 'e.ts']);
			store.deleteAll();
			store.save();

			const store2 = new ChangelistStore(tmpDir);
			store2.load();
			expect(store2.getAll()).toEqual({});
			expect(store2.getNames()).toEqual([]);
		});
	});

	describe('findChangelist', () => {
		it('finds which changelist contains a file', () => {
			store.addFiles('feat', ['src/a.ts']);
			store.addFiles('bug', ['src/b.ts']);
			expect(store.findChangelist('src/a.ts')).toBe('feat');
			expect(store.findChangelist('src/b.ts')).toBe('bug');
		});

		it('returns null for unassigned files', () => {
			expect(store.findChangelist('unknown.ts')).toBeNull();
		});
	});

	describe('getFilePath', () => {
		it('returns path to cl.json inside .git', () => {
			expect(store.getFilePath()).toBe(path.join(tmpDir, '.git', 'cl.json'));
		});
	});

	describe('getFiles', () => {
		it('returns empty array for non-existent changelist', () => {
			expect(store.getFiles('nonexistent')).toEqual([]);
		});
	});

	describe('interop — round-trip save/load', () => {
		it('preserves data through save and reload', () => {
			store.addFiles('feature', ['src/a.ts', 'src/b.ts']);
			store.addFiles('bugfix', ['fix.ts']);
			store.save();

			const store2 = new ChangelistStore(tmpDir);
			store2.load();
			expect(store2.getFiles('feature')).toEqual(['src/a.ts', 'src/b.ts']);
			expect(store2.getFiles('bugfix')).toEqual(['fix.ts']);
		});

		it('empty changelists are dropped on round-trip', () => {
			store.createChangelist('empty');
			store.addFiles('filled', ['a.ts']);
			store.save();

			const store2 = new ChangelistStore(tmpDir);
			store2.load();
			expect(store2.getNames()).toEqual(['filled']);
		});
	});
});

// ── findStaleEntries / prune ────────────────────────────────────────────────

describe('findStaleEntries', () => {
	// Untracked files are listed one by one (git status --untracked-files=all)
	const status = new Map([
		['modified.ts', ' M'],
		['deleted.ts', ' D'],
		['newdir/file.ts', '??'],
		['src/lib/changed.ts', 'M '],
		['gone/a.py', ' D'],
	]);
	const dirs = new Set(['src/lib', 'src/lib/', 'src/other', 'newdir', 'linkdir']);

	it('flags only entries Git reports nothing for', () => {
		const stale = findStaleEntries({
			a: ['modified.ts', 'clean.ts', 'deleted.ts'],
			b: ['newdir/file.ts', 'src/lib', 'src/lib/', 'src/other'],
			c: ['clean2.ts'],
			empty: [],
		}, status, e => dirs.has(e));
		expect(stale).toEqual({ a: ['clean.ts'], b: ['src/other'], c: ['clean2.ts'] });
	});

	it('flags missing entries inside an untracked directory', () => {
		const stale = findStaleEntries({ a: ['newdir/file.ts', 'newdir/missing.txt', 'newdir/ignored.log'] }, status, e => dirs.has(e));
		expect(stale).toEqual({ a: ['newdir/missing.txt', 'newdir/ignored.log'] });
	});

	it('keeps a directory entry only while it is a real directory, as git-cl does', () => {
		// gone/ was deleted (its file shows as deleted); newdir is a real directory
		const stale = findStaleEntries({ a: ['gone', 'newdir'] }, status, e => dirs.has(e));
		expect(stale).toEqual({ a: ['gone'] });
	});
});

describe('ChangelistStore.prune', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-cl-prune-'));
		fs.mkdirSync(path.join(tmpDir, '.git'));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('removes stale files, deletes emptied changelists, keeps already-empty ones', () => {
		fs.writeFileSync(path.join(tmpDir, '.git', 'cl.json'),
			JSON.stringify({ a: ['x', 'y'], b: ['z'], planned: [] }));
		const store = new ChangelistStore(tmpDir);
		store.load();
		store.prune({ a: ['x'], b: ['z'] });
		expect(store.getAll()).toEqual({ a: ['y'], planned: [] });
	});
});
