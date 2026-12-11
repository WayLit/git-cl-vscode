import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { StashStore, describeStashOrigin, type StashMetadata } from './stashStore';
import { MetadataLoadError } from './metadataFile';

function makeMetadata(overrides: Partial<StashMetadata> = {}): StashMetadata {
	return {
		stash_ref: 'stash@{0}',
		stash_message: 'git-cl-stash:feature:2026-01-01T00:00:00Z',
		files: ['src/a.ts'],
		timestamp: '2026-01-01T00:00:00Z',
		source_branch: 'main',
		file_categories: {
			unstaged_changes: ['src/a.ts'],
			staged_additions: [],
			untracked: [],
			deleted_files: [],
		},
		...overrides,
	};
}

describe('StashStore', () => {
	let tmpDir: string;
	let gitDir: string;
	let store: StashStore;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-test-'));
		gitDir = path.join(tmpDir, '.git');
		fs.mkdirSync(gitDir);
		store = new StashStore(tmpDir);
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

		it('loads valid cl-stashes.json', () => {
			const meta = makeMetadata();
			const data = { feature: meta };
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), JSON.stringify(data));
			store.load();
			expect(store.getAll()).toEqual(data);
			expect(store.getNames()).toEqual(['feature']);
		});

		// The record format git-cl writes (1.6.5+), as in issue #33
		const gitClRecord = {
			stash_ref: 'stash@{0}',
			stash_message: 'git-cl-stash:one:20261125_191830',
			files: ['a.txt', 'gone.txt'],
			timestamp: '2026-11-25T19:18:30.123456',
			source_branch: null,
			file_categories: {
				unstaged_changes: ['a.txt'],
				staged_additions: [],
				untracked: [],
				deleted_files: ['gone.txt'],
			},
			stash_commit: '3f2a9c0d1e2b3a4c5d6e7f8091a2b3c4d5e6f708',
			added_by_a_future_version: { anything: true },
		};

		it('keeps records written by git-cl, with unknown fields, when saving its own', () => {
			const file = path.join(gitDir, 'cl-stashes.json');
			fs.writeFileSync(file, JSON.stringify({ one: gitClRecord }));
			store.load();
			expect(store.getNames()).toEqual(['one']);
			store.setStash('two', makeMetadata());
			store.save();
			expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ one: gitClRecord, two: makeMetadata() });
		});

		it('accepts minimal records: only stash_ref and files are required', () => {
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), JSON.stringify({ min: { stash_ref: 'stash@{0}', files: ['a.ts'] } }));
			store.load();
			expect(store.getStash('min')?.files).toEqual(['a.ts']);
			expect(store.getStashedFiles()).toEqual(new Set(['a.ts']));
		});

		it('accepts records from older extension versions (deleted instead of deleted_files)', () => {
			const old = { ...makeMetadata(), file_categories: { unstaged_changes: [], staged_additions: [], untracked: [], deleted: ['x.ts'] } };
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), JSON.stringify({ old }));
			store.load();
			expect(store.getStash('old')).toEqual(old);
		});

		it('treats an empty file as no stashes', () => {
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '');
			store.load();
			expect(store.getAll()).toEqual({});
		});

		it('treats a file of only whitespace as no stashes, by Python\'s rules as git-cl does', () => {
			for (const blank of ['\x0b\x0c', '\x1c \u0085', '\u00a0\u2003\u3000\n']) {
				fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), blank);
				store.load();
				expect(store.getAll()).toEqual({});
			}
			// A byte order mark is not whitespace to Python either
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '\ufeff');
			expect(() => store.load()).toThrow();
		});

		// Like git-cl 1.6.4+: a damaged file stops instead of being read as empty and overwritten
		it.each([
			['malformed JSON', '{broken', /not valid JSON/],
			['an array', '[]', /expected an object/],
			['null', 'null', /expected an object/],
			['a record that is not an object', JSON.stringify({ x: 'string' }), /'x' is not an object/],
			['a record without stash_ref', JSON.stringify({ x: { files: [] } }), /'x' has no valid 'stash_ref'/],
			['a record without files', JSON.stringify({ x: { stash_ref: 'stash@{0}' } }), /'x' has no valid 'files'/],
			['a non-string stash_commit', JSON.stringify({ x: { stash_ref: 's', files: [], stash_commit: 1 } }), /invalid 'stash_commit'/],
			['file_categories set to null', JSON.stringify({ x: { stash_ref: 's', files: [], file_categories: null } }), /invalid 'file_categories'/],
			['a category that is not a list', JSON.stringify({ x: { stash_ref: 's', files: [], file_categories: { untracked: 'a' } } }), /invalid 'file_categories'/],
		])('refuses %s and never overwrites the file', (_label, content, problem) => {
			const file = path.join(gitDir, 'cl-stashes.json');
			fs.writeFileSync(file, content);
			expect(() => store.load()).toThrow(MetadataLoadError);
			expect(() => store.load()).toThrow(problem);
			store.setStash('new', makeMetadata());
			expect(() => store.save()).toThrow(/Refusing to overwrite/);
			expect(fs.readFileSync(file, 'utf-8')).toBe(content);
		});
	});

	describe('strict UTF-8', () => {
		it('refuses invalid UTF-8 instead of saving replacement characters back', () => {
			const file = path.join(gitDir, 'cl-stashes.json');
			const bytes = Buffer.concat([Buffer.from('{"x": {"stash_ref": "s", "files": ["a'), Buffer.from([0xff]), Buffer.from('.txt"]}}')]);
			fs.writeFileSync(file, bytes);
			expect(() => store.load()).toThrow(/not valid UTF-8/);
			expect(fs.readFileSync(file).equals(bytes)).toBe(true);
		});

		it('refuses to save over a file damaged since it was loaded', () => {
			store.load();
			store.setStash('x', makeMetadata());
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '{ broken');
			expect(() => store.save()).toThrow(/not valid JSON/);
			expect(fs.readFileSync(path.join(gitDir, 'cl-stashes.json'), 'utf-8')).toBe('{ broken');
		});

		it('refuses a file with a byte order mark, as git-cl does', () => {
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '\uFEFF{}');
			expect(() => store.load()).toThrow(/not valid JSON/);
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '\uFEFF');
			expect(() => store.load()).toThrow(/not valid JSON/);
		});

		it.skipIf(process.platform === 'win32')('writes the file private to the user, like git-cl', () => {
			store.setStash('x', makeMetadata());
			store.save();
			expect(fs.statSync(path.join(gitDir, 'cl-stashes.json')).mode & 0o777).toBe(0o600);
		});

		it('reads valid non-ASCII paths', () => {
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), JSON.stringify({ x: { stash_ref: 's', files: ['ü.txt'] } }));
			store.load();
			expect(store.getStash('x')?.files).toEqual(['ü.txt']);
		});
	});

	describe('describeStashOrigin', () => {
		it('names the branch, or a detached HEAD, and leaves out a missing or invalid time', () => {
			expect(describeStashOrigin(makeMetadata())).toMatch(/^stashed from main, /);
			expect(describeStashOrigin({ stash_ref: 's', files: [], source_branch: null })).toBe('stashed from detached HEAD');
			expect(describeStashOrigin({ stash_ref: 's', files: [], source_branch: 'dev', timestamp: 'garbage' })).toBe('stashed from dev');
		});
	});

	describe('MetadataLoadError hint', () => {
		it('explains how to continue without the file', () => {
			fs.writeFileSync(path.join(gitDir, 'cl-stashes.json'), '{broken');
			try {
				store.load();
				expect.unreachable();
			} catch (err) {
				expect((err as MetadataLoadError).hint).toContain('cl-stashes.json.broken');
				expect((err as MetadataLoadError).hint).toContain('git stash list');
			}
		});
	});

	describe('save', () => {
		it('saves stash data to disk', () => {
			const meta = makeMetadata();
			store.setStash('feature', meta);
			store.save();
			const raw = fs.readFileSync(path.join(gitDir, 'cl-stashes.json'), 'utf-8');
			const parsed = JSON.parse(raw);
			expect(parsed).toEqual({ feature: meta });
		});

		it('saves empty object when no stashes', () => {
			store.save();
			const raw = fs.readFileSync(path.join(gitDir, 'cl-stashes.json'), 'utf-8');
			expect(JSON.parse(raw)).toEqual({});
		});

		it('creates parent directory if it does not exist', () => {
			fs.rmSync(gitDir, { recursive: true });
			store.setStash('test', makeMetadata());
			store.save();
			expect(fs.existsSync(path.join(gitDir, 'cl-stashes.json'))).toBe(true);
		});
	});

	describe('getStash', () => {
		it('returns metadata for existing stash', () => {
			const meta = makeMetadata();
			store.setStash('feature', meta);
			expect(store.getStash('feature')).toEqual(meta);
		});

		it('returns undefined for non-existent stash', () => {
			expect(store.getStash('nonexistent')).toBeUndefined();
		});
	});

	describe('setStash', () => {
		it('adds a new stash entry', () => {
			const meta = makeMetadata();
			store.setStash('feature', meta);
			expect(store.getNames()).toContain('feature');
		});

		it('overwrites existing stash entry', () => {
			store.setStash('feature', makeMetadata({ stash_ref: 'stash@{0}' }));
			store.setStash('feature', makeMetadata({ stash_ref: 'stash@{1}' }));
			expect(store.getStash('feature')?.stash_ref).toBe('stash@{1}');
		});
	});

	describe('removeStash', () => {
		it('removes a stash entry and returns its metadata', () => {
			const meta = makeMetadata();
			store.setStash('feature', meta);
			const removed = store.removeStash('feature');
			expect(removed).toEqual(meta);
			expect(store.getNames()).not.toContain('feature');
		});

		it('returns undefined for non-existent stash', () => {
			expect(store.removeStash('nonexistent')).toBeUndefined();
		});
	});

	describe('multiple stashes', () => {
		it('stores and retrieves multiple stashes independently', () => {
			const metaA = makeMetadata({ stash_ref: 'stash@{0}', files: ['a.ts'] });
			const metaB = makeMetadata({ stash_ref: 'stash@{1}', files: ['b.ts'] });
			const metaC = makeMetadata({ stash_ref: 'stash@{2}', files: ['c.ts'] });
			store.setStash('cl-a', metaA);
			store.setStash('cl-b', metaB);
			store.setStash('cl-c', metaC);
			expect(store.getNames()).toEqual(['cl-a', 'cl-b', 'cl-c']);
			expect(store.getStash('cl-b')?.stash_ref).toBe('stash@{1}');
		});

		it('selective removal leaves other stashes intact', () => {
			store.setStash('cl-a', makeMetadata({ files: ['a.ts'] }));
			store.setStash('cl-b', makeMetadata({ files: ['b.ts'] }));
			store.setStash('cl-c', makeMetadata({ files: ['c.ts'] }));
			store.removeStash('cl-b');
			expect(store.getNames()).toEqual(['cl-a', 'cl-c']);
			expect(store.getStash('cl-b')).toBeUndefined();
			expect(store.getStash('cl-a')?.files).toEqual(['a.ts']);
			expect(store.getStash('cl-c')?.files).toEqual(['c.ts']);
		});
	});

	describe('getStashedFiles', () => {
		it('returns set of all files across all stashes', () => {
			store.setStash('a', makeMetadata({ files: ['x.ts', 'y.ts'] }));
			store.setStash('b', makeMetadata({ files: ['y.ts', 'z.ts'] }));
			const files = store.getStashedFiles();
			expect(files).toEqual(new Set(['x.ts', 'y.ts', 'z.ts']));
		});

		it('returns empty set when no stashes', () => {
			expect(store.getStashedFiles()).toEqual(new Set());
		});

		it('updates after partial removal', () => {
			store.setStash('a', makeMetadata({ files: ['x.ts', 'y.ts'] }));
			store.setStash('b', makeMetadata({ files: ['y.ts', 'z.ts'] }));
			store.removeStash('a');
			const files = store.getStashedFiles();
			expect(files).toEqual(new Set(['y.ts', 'z.ts']));
		});
	});

	describe('getFilePath', () => {
		it('returns path to cl-stashes.json inside .git', () => {
			expect(store.getFilePath()).toBe(path.join(tmpDir, '.git', 'cl-stashes.json'));
		});
	});

	describe('metadata structure', () => {
		it('preserves snake_case keys for Python interop', () => {
			const meta = makeMetadata();
			store.setStash('test', meta);
			store.save();
			const raw = fs.readFileSync(path.join(gitDir, 'cl-stashes.json'), 'utf-8');
			const parsed = JSON.parse(raw);
			const entry = parsed.test;
			expect(entry).toHaveProperty('stash_ref');
			expect(entry).toHaveProperty('stash_message');
			expect(entry).toHaveProperty('source_branch');
			expect(entry).toHaveProperty('file_categories');
			expect(entry.file_categories).toHaveProperty('unstaged_changes');
			expect(entry.file_categories).toHaveProperty('staged_additions');
		});
	});

	describe('round-trip save/load', () => {
		it('preserves data through save and reload', () => {
			const meta = makeMetadata({ files: ['a.ts', 'b.ts'] });
			store.setStash('feature', meta);
			store.save();

			const store2 = new StashStore(tmpDir);
			store2.load();
			expect(store2.getStash('feature')).toEqual(meta);
		});
	});
});
