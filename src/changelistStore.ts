import * as path from 'path';
import { dictionary, isPlainObject, isStringList, readMetadataFile, writeMetadataFile } from './metadataFile';

/** JSON shape of cl.json: mapping of changelist name → file paths */
export type ChangelistData = Record<string, string[]>;

/**
 * Reserved names that cannot be used as changelist names: exactly git-cl's
 * set (clutil_validate_name), so both tools accept the same names.
 */
const GIT_RESERVED_WORDS = new Set([
	'HEAD', 'FETCH_HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'index',
]);

/** Pattern for valid changelist names: alphanumeric, hyphens, underscores, dots */
const VALID_NAME_RE = /^[a-zA-Z0-9._-]+$/;

const MAX_NAME_LENGTH = 100;

/**
 * Validate a changelist name.
 * Returns null if valid, or an error message string if invalid.
 */
export function validateChangelistName(name: string): string | null {
	if (!name || name.length === 0) {
		return 'Changelist name cannot be empty';
	}
	if (name.length > MAX_NAME_LENGTH) {
		return `Changelist name must be at most ${MAX_NAME_LENGTH} characters`;
	}
	if (!VALID_NAME_RE.test(name)) {
		return 'Changelist name may only contain alphanumeric characters, hyphens, underscores, and dots';
	}
	if (/^\.+$/.test(name)) {
		return 'Changelist name cannot be only dots';
	}
	if (GIT_RESERVED_WORDS.has(name)) {
		return `"${name}" is a reserved git name and cannot be used as a changelist name`;
	}
	return null;
}

/**
 * Sanitize and validate a file path relative to the git root.
 * Returns the normalized relative path, or throws on invalid input.
 */
export function sanitizeFilePath(filePath: string, gitRoot: string): string {
	if (!filePath || filePath.length === 0) {
		throw new Error('File path cannot be empty');
	}

	// Reject absolute paths
	if (path.isAbsolute(filePath)) {
		throw new Error(`Absolute paths are not allowed: ${filePath}`);
	}

	// Normalize and resolve
	const normalized = path.normalize(filePath);

	// Reject path traversal
	// ".." as a path component, not as the start of a name such as "..config"
	if (normalized === '..' || normalized.startsWith(`..${path.sep}`) || normalized.includes(`${path.sep}..${path.sep}`) || normalized.endsWith(`${path.sep}..`)) {
		throw new Error(`Path traversal is not allowed: ${filePath}`);
	}

	// Reject unsafe characters (null bytes, control chars)
	if (/[\x00-\x1f]/.test(filePath)) {
		throw new Error(`Unsafe characters in path: ${filePath}`);
	}

	// Ensure resolved path stays within git root
	// Normalize gitRoot so the startsWith comparison is consistent with path.resolve output
	const resolvedRoot = path.resolve(gitRoot);
	const resolved = path.resolve(gitRoot, normalized);
	if (!resolved.startsWith(resolvedRoot + path.sep) && resolved !== resolvedRoot) {
		throw new Error(`Path escapes git root: ${filePath}`);
	}

	// Return forward-slash normalized relative path (git convention)
	return normalized.split(path.sep).join('/');
}

/** Check changelist data the way git-cl does. Returns the first problem, or null. */
export function checkChangelistData(data: unknown): string | null {
	if (!isPlainObject(data)) {
		return 'expected an object mapping changelist names to file lists';
	}
	for (const [name, files] of Object.entries(data)) {
		if (!isStringList(files)) {
			return `changelist '${name}' is not a list of file paths`;
		}
	}
	return null;
}

/**
 * ChangelistStore manages cl.json — the mapping of changelist names
 * to arrays of relative file paths.
 *
 * Data format is compatible with the Python git-cl tool.
 */
/** Own-key check, so names like "constructor" are not found on Object.prototype. */
function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

export class ChangelistStore {
	private readonly filePath: string;
	private data: ChangelistData = dictionary();
	private loaded = true;

	/** @param gitDir the worktree's own git directory (`git rev-parse --git-dir`), where git-cl keeps its files */
	constructor(private readonly gitRoot: string, gitDir?: string) {
		this.filePath = path.join(gitDir ?? path.join(gitRoot, '.git'), 'cl.json');
	}

	/**
	 * Load changelists from disk. A missing or empty file is no data.
	 * Throws MetadataLoadError if the file cannot be used; saving is then
	 * refused until a load succeeds, so the file is never overwritten.
	 */
	load(): void {
		this.loaded = false;
		this.data = dictionary();
		this.data = dictionary(Object.entries(readMetadataFile(this.filePath, checkChangelistData) as ChangelistData));
		this.loaded = true;
	}

	/** Save changelists to disk. Empty changelists are omitted. */
	save(): void {
		if (!this.loaded) {
			throw new Error(`Refusing to overwrite ${this.filePath}: it could not be read.`);
		}
		// Damaged since it was loaded? Then this throws rather than overwrite it
		readMetadataFile(this.filePath, checkChangelistData);
		const toWrite: ChangelistData = dictionary();
		for (const [name, files] of Object.entries(this.data)) {
			if (files.length > 0) {
				toWrite[name] = files;
			}
		}
		writeMetadataFile(this.filePath, toWrite);
	}

	/** Get all changelists (including empty ones in memory). */
	getAll(): Readonly<ChangelistData> {
		return this.data;
	}

	/** Get files in a specific changelist. Returns empty array if not found. */
	getFiles(name: string): readonly string[] {
		return hasOwn(this.data, name) ? this.data[name] : [];
	}

	/** Get all changelist names. */
	getNames(): string[] {
		return Object.keys(this.data);
	}

	/**
	 * Add files to a changelist. Creates the changelist if it doesn't exist.
	 * Files are automatically removed from any other changelist (single-ownership).
	 * Validates name and sanitizes paths.
	 *
	 * @param stashStore - optional StashStore to check for stash conflicts
	 */
	addFiles(
		name: string,
		files: string[],
		stashStore?: { getStashedFiles(): Set<string> },
		{ validateName = true }: { validateName?: boolean } = {},
	): void {
		// Unstash restores a name the metadata already holds, which may predate today's rules
		const nameError = validateName ? validateChangelistName(name) : null;
		if (nameError) {
			throw new Error(nameError);
		}

		const sanitized = files.map(f => sanitizeFilePath(f, this.gitRoot));

		// Check stash conflicts
		if (stashStore) {
			const stashedFiles = stashStore.getStashedFiles();
			const conflicts = sanitized.filter(f => stashedFiles.has(f));
			if (conflicts.length > 0) {
				throw new Error(
					`Cannot add files that are in stashed changelists: ${conflicts.join(', ')}`
				);
			}
		}

		// Remove files from any existing changelist (single-ownership)
		const fileSet = new Set(sanitized);
		for (const [clName, clFiles] of Object.entries(this.data)) {
			this.data[clName] = clFiles.filter(f => !fileSet.has(f));
		}

		// Add to target changelist
		if (!hasOwn(this.data, name)) {
			this.data[name] = [];
		}
		const existing = new Set(this.data[name]);
		for (const f of sanitized) {
			if (!existing.has(f)) {
				this.data[name].push(f);
				existing.add(f);
			}
		}
	}

	/** Remove files from a specific changelist. */
	removeFiles(name: string, files: string[]): void {
		if (!hasOwn(this.data, name)) {
			return;
		}
		const toRemove = new Set(files.map(f => sanitizeFilePath(f, this.gitRoot)));
		this.data[name] = this.data[name].filter(f => !toRemove.has(f));
	}

	/** Create an empty changelist. */
	createChangelist(name: string): void {
		const nameError = validateChangelistName(name);
		if (nameError) {
			throw new Error(nameError);
		}
		if (!hasOwn(this.data, name)) {
			this.data[name] = [];
		}
	}

	/** Delete a changelist entirely. Returns the files that were in it. */
	deleteChangelist(name: string): string[] {
		const files = hasOwn(this.data, name) ? this.data[name] : [];
		delete this.data[name];
		return [...files];
	}

	/** Remove stale entries; changelists emptied by this are deleted, like `git cl prune`. */
	prune(stale: Readonly<ChangelistData>): void {
		for (const [name, files] of Object.entries(stale)) {
			const current = hasOwn(this.data, name) ? this.data[name] : undefined;
			if (!current) {
				continue;
			}
			const remove = new Set(files);
			const kept = current.filter(f => !remove.has(f));
			if (kept.length === 0) {
				delete this.data[name];
			} else {
				this.data[name] = kept;
			}
		}
	}

	/**
	 * Rename a changelist, or merge it into `target` if that exists, like
	 * `git cl move`. A rename keeps the changelist's place in the list.
	 * Only metadata changes; files and Git are not touched.
	 *
	 * @param stashedNames names of stashed changelists, which can be neither source nor target
	 * @returns 'renamed' or 'merged'
	 */
	moveChangelist(source: string, target: string, stashedNames: ReadonlySet<string> = new Set()): 'renamed' | 'merged' {
		const nameError = validateChangelistName(target);
		if (nameError) {
			throw new Error(nameError);
		}
		if (source === target) {
			throw new Error(`Source and target are both "${source}"`);
		}
		if (!hasOwn(this.data, source)) {
			throw new Error(stashedNames.has(source)
				? `Changelist "${source}" is stashed; unstash it before moving it`
				: `Changelist "${source}" not found`);
		}
		// An active changelist with the name of a stashed one would block unstashing it
		if (stashedNames.has(target)) {
			throw new Error(`Changelist "${target}" is stashed; unstash it first, or choose another name`);
		}
		const targetFiles = hasOwn(this.data, target) ? this.data[target] : undefined;
		if (!targetFiles) {
			this.data = dictionary(
				Object.entries(this.data).map(([name, files]) => [name === source ? target : name, files] as const)
			);
			return 'renamed';
		}
		for (const f of this.data[source]) {
			if (!targetFiles.includes(f)) {
				targetFiles.push(f);
			}
		}
		delete this.data[source];
		return 'merged';
	}

	/** Delete all changelists. */
	deleteAll(): void {
		this.data = dictionary();
	}

	/** Find which changelist a file belongs to. Returns null if unassigned. */
	findChangelist(filePath: string): string | null {
		const sanitized = sanitizeFilePath(filePath, this.gitRoot);
		for (const [name, files] of Object.entries(this.data)) {
			if (files.includes(sanitized)) {
				return name;
			}
		}
		return null;
	}

	/** Get the path to cl.json */
	getFilePath(): string {
		return this.filePath;
	}
}

/**
 * Find changelist entries that `git cl prune` would remove: entries Git reports
 * nothing for (unchanged, gitignored, or missing and unknown to Git).
 * A directory entry is kept while any file inside it has a status.
 * `status` comes from plain `git status --porcelain`, which collapses untracked
 * directories to "dir/", so entries inside such a directory count as having a status.
 */
export function findStaleEntries(
	changelists: Readonly<ChangelistData>,
	status: ReadonlyMap<string, string>,
): ChangelistData {
	const statusPaths = [...status.keys()];
	const isStale = (entry: string): boolean => {
		if (status.has(entry)) {
			return false;
		}
		const prefix = entry.replace(/\/+$/, '') + '/';
		return !statusPaths.some(p => p.startsWith(prefix) || (p.endsWith('/') && entry.startsWith(p)));
	};

	const stale: ChangelistData = dictionary();
	for (const [name, files] of Object.entries(changelists)) {
		const staleFiles = files.filter(isStale);
		if (staleFiles.length > 0) {
			stale[name] = staleFiles;
		}
	}
	return stale;
}
