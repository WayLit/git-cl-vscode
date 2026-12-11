import * as fs from 'fs';
import * as path from 'path';

/**
 * Raised when cl.json or cl-stashes.json exists but cannot be used.
 * Like git-cl (1.6.4+), the extension then stops instead of treating the
 * file as empty, which would overwrite it on the next save.
 */
export class MetadataLoadError extends Error {
	constructor(readonly filePath: string, readonly problem: string) {
		super(`Cannot use ${filePath}: ${problem}.`);
		this.name = 'MetadataLoadError';
	}

	/** How to get going again, mirroring git-cl's recovery hint. */
	get hint(): string {
		const consequence = path.basename(this.filePath) === 'cl-stashes.json'
			? 'Stashed changelists are then forgotten; their changes stay in "git stash list".'
			: 'Changelists then start empty; your files are not affected.';
		return `Repair the file, or rename it to ${path.basename(this.filePath)}.broken to continue without it. ${consequence}`;
	}
}

/**
 * Read and check a metadata file. A missing or empty file counts as no data.
 * Anything else that is wrong throws MetadataLoadError.
 *
 * @param check returns a description of the first problem, or null if the data is usable
 */
export function readMetadataFile(filePath: string, check: (data: unknown) => string | null): Record<string, unknown> {
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(filePath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			return {};
		}
		throw new MetadataLoadError(filePath, err instanceof Error ? err.message : String(err));
	}
	let raw: string;
	try {
		// Strict, like git-cl: lenient decoding would turn invalid bytes into
		// U+FFFD, and the next save would write the changed paths back
		// ignoreBOM keeps a byte order mark, so that JSON.parse rejects it as git-cl does
		raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new MetadataLoadError(filePath, 'not valid UTF-8');
	}
	// Python's whitespace (git-cl checks content.strip()), not JavaScript's: no BOM
	if (/^[\t\n\x0b\x0c\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/.test(raw)) {
		return {};
	}
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch (err) {
		throw new MetadataLoadError(filePath, `not valid JSON (${err instanceof Error ? err.message : String(err)})`);
	}
	const problem = check(data);
	if (problem !== null) {
		throw new MetadataLoadError(filePath, problem);
	}
	return data as Record<string, unknown>;
}

/**
 * Write a metadata file atomically: write a temporary file in the same
 * directory, then rename it over the target, as git-cl does.
 */
export function writeMetadataFile(filePath: string, data: unknown): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
	try {
		// Private, like the files git-cl writes (mkstemp creates them with mode 0600)
		fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
		fs.renameSync(tmpPath, filePath);
	} catch (err) {
		try { fs.unlinkSync(tmpPath); } catch { /* already gone */ }
		throw err;
	}
}

/**
 * A copy without a prototype, so that any changelist name, even
 * "__proto__" or "constructor", is an ordinary key.
 */
export function dictionary<T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> {
	const result = Object.create(null) as Record<string, T>;
	for (const [key, value] of entries) {
		result[key] = value;
	}
	return result;
}

export function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(v => typeof v === 'string');
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
