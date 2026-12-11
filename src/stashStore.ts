import * as path from 'path';
import { dictionary, isPlainObject, isStringList, readMetadataFile, writeMetadataFile } from './metadataFile';

/**
 * Categories of files in a stash. git-cl writes `deleted_files`; only
 * `untracked` is read back on unstash. Other categories are kept as they are.
 */
export interface FileCategories {
	unstaged_changes?: string[];
	staged_additions?: string[];
	untracked?: string[];
	deleted_files?: string[];
	[category: string]: string[] | undefined;
}

/**
 * A stash record in cl-stashes.json. git-cl requires `stash_ref` and `files`;
 * everything else is optional. Fields this extension does not know are kept
 * when the file is written back (see git-cl's "Metadata Compatibility").
 */
export interface StashMetadata {
	stash_ref: string;
	files: string[];
	/** Commit hash of the Git stash (git-cl 1.6.5+); identifies it exactly. */
	stash_commit?: string;
	stash_message?: string;
	timestamp?: string;
	/** null when stashed from a detached HEAD. */
	source_branch?: string | null;
	file_categories?: FileCategories;
	[field: string]: unknown;
}

/** JSON shape of cl-stashes.json: mapping of changelist name → stash metadata */
export type StashData = Record<string, StashMetadata>;

/** Check stash data the way git-cl does. Returns the first problem, or null. */
export function checkStashData(data: unknown): string | null {
	if (!isPlainObject(data)) {
		return 'expected an object mapping changelist names to stash records';
	}
	for (const [name, record] of Object.entries(data)) {
		if (!isPlainObject(record)) {
			return `the record for '${name}' is not an object`;
		}
		if (typeof record.stash_ref !== 'string') {
			return `the record for '${name}' has no valid 'stash_ref'`;
		}
		if (!isStringList(record.files)) {
			return `the record for '${name}' has no valid 'files' list`;
		}
		if (record.stash_commit !== undefined && typeof record.stash_commit !== 'string') {
			return `the record for '${name}' has an invalid 'stash_commit'`;
		}
		const categories = record.file_categories === undefined ? {} : record.file_categories;
		if (!isPlainObject(categories) || !Object.values(categories).every(isStringList)) {
			return `the record for '${name}' has invalid 'file_categories'`;
		}
	}
	return null;
}

/**
 * StashStore manages cl-stashes.json — the mapping of changelist names
 * to stash metadata.
 *
 * Data format is compatible with the Python git-cl tool.
 */
export class StashStore {
	private readonly filePath: string;
	private data: StashData = dictionary();
	private loaded = true;

	/** @param gitDir the worktree's own git directory (`git rev-parse --git-dir`), where git-cl keeps its files */
	constructor(private readonly gitRoot: string, gitDir?: string) {
		this.filePath = path.join(gitDir ?? path.join(gitRoot, '.git'), 'cl-stashes.json');
	}

	/**
	 * Load stash data from disk. A missing or empty file is no data.
	 * Throws MetadataLoadError if the file cannot be used; saving is then
	 * refused until a load succeeds, so the file is never overwritten.
	 */
	load(): void {
		this.loaded = false;
		this.data = dictionary();
		this.data = dictionary(Object.entries(readMetadataFile(this.filePath, checkStashData) as StashData));
		this.loaded = true;
	}

	/** Save stash data to disk. */
	save(): void {
		if (!this.loaded) {
			throw new Error(`Refusing to overwrite ${this.filePath}: it could not be read.`);
		}
		// Damaged since it was loaded? Then this throws rather than overwrite it
		readMetadataFile(this.filePath, checkStashData);
		writeMetadataFile(this.filePath, this.data);
	}

	/** Get all stashed changelists. */
	getAll(): Readonly<StashData> {
		return this.data;
	}

	/** Get metadata for a specific stashed changelist. */
	getStash(name: string): Readonly<StashMetadata> | undefined {
		return Object.prototype.hasOwnProperty.call(this.data, name) ? this.data[name] : undefined;
	}

	/** Get all stashed changelist names. */
	getNames(): string[] {
		return Object.keys(this.data);
	}

	/** Add or update a stashed changelist entry. */
	setStash(name: string, metadata: StashMetadata): void {
		this.data[name] = metadata;
	}

	/** Remove a stashed changelist entry. Returns the metadata or undefined. */
	removeStash(name: string): StashMetadata | undefined {
		const meta = this.data[name];
		delete this.data[name];
		return meta;
	}

	/** Get the set of all files across all stashed changelists. */
	getStashedFiles(): Set<string> {
		const files = new Set<string>();
		for (const meta of Object.values(this.data)) {
			for (const f of meta.files) {
				files.add(f);
			}
		}
		return files;
	}

	/** Get the path to cl-stashes.json */
	getFilePath(): string {
		return this.filePath;
	}
}

/** "stashed from main, 1/2/2026"-style origin text; tolerates records without branch or time. */
export function describeStashOrigin(meta: Readonly<StashMetadata>): string {
	const branch = typeof meta.source_branch === 'string' && meta.source_branch ? meta.source_branch : 'detached HEAD';
	const time = typeof meta.timestamp === 'string' ? new Date(meta.timestamp) : undefined;
	return time && !isNaN(time.getTime())
		? `stashed from ${branch}, ${time.toLocaleDateString()}`
		: `stashed from ${branch}`;
}
