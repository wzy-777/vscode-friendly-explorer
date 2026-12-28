import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';

export type TThumbnailBucket = 'grid' | 'list';

/** Bump when the decoder or output spec changes; old files become unreachable. */
export const THUMBNAIL_SCHEMA_VERSION = 'v1';
const DECODER_VERSION = 'sharp@0.35.6:r1';
const THUMBNAIL_PX: Record<TThumbnailBucket, number> = { grid: 448, list: 64 };
const WEBP_QUALITY = 75;
const ALPHA_QUALITY = 80;
const MAX_INPUT_PIXELS = 50_000_000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const GENERATION_CONCURRENCY = 2;
const MEMORY_CACHE_LIMIT = 2000;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Formats sharp can decode here. SVG is deliberately excluded (rasterizing
 * untrusted SVG is a CPU/memory and librsvg attack surface; Chromium renders
 * it crisply), animated GIF is excluded so animation keeps working, and
 * BMP/ICO are not supported by the shipped libvips build.
 */
const GENERATABLE_EXTENSIONS = new Set([
	'jpg', 'jpe', 'jpeg', 'jif', 'jfif', 'jfi', 'png', 'webp', 'avif',
]);

export function canGenerateThumbnail(file: { isImage: boolean, ext: string }) {
	return file.isImage && GENERATABLE_EXTENSIONS.has(file.ext.toLowerCase());
}

export function thumbnailBucket(viewMode: string): TThumbnailBucket {
	return viewMode === 'list' ? 'list' : 'grid';
}

/**
 * Stable directory name for a source URI. Windows file URIs are lowercased
 * because watcher events can report a different case than the listing.
 */
export function thumbnailId(uri: vscode.Uri) {
	const key = uri.scheme === 'file' && process.platform === 'win32'
		? `file:${uri.fsPath.toLowerCase()}`
		: uri.toString();
	return utils.hash256(key);
}

/* ------------------------------ sharp ------------------------------ */

type TSharpPipeline = {
	rotate(): TSharpPipeline,
	resize(options: Record<string, unknown>): TSharpPipeline,
	webp(options: Record<string, unknown>): TSharpPipeline,
	toBuffer(): Promise<Buffer>,
};

type TSharpInstance = TSharpPipeline & {
	metadata(): Promise<{ width?: number, height?: number, pages?: number }>,
};

type TSharpFactory = {
	(input: string | Uint8Array, options?: Record<string, unknown>): TSharpInstance,
	cache?: (options?: boolean) => unknown,
	concurrency?: (threads?: number) => unknown,
};

let sharpModule: TSharpFactory | null | undefined;

/**
 * Lazy require: activation must keep working on hosts where sharp cannot
 * load (old VS Code Node, unsupported glibc/arch, web extension host).
 */
function loadSharp(): TSharpFactory | undefined {
	if (sharpModule !== undefined) { return sharpModule ?? undefined; }
	try {
		sharpModule = require('sharp') as TSharpFactory;
		// Thumbnails are cheap and cached on disk; do not let libvips keep
		// decoded buffers around, and bound its worker threads.
		sharpModule.cache?.(false);
		sharpModule.concurrency?.(2);
	} catch {
		sharpModule = null;
	}
	return sharpModule ?? undefined;
}

async function renderThumbnail(uri: vscode.Uri, bucket: TThumbnailBucket) {
	const sharp = loadSharp();
	if (!sharp) { return undefined; }
	const input = uri.scheme === 'file'
		? uri.fsPath
		: await vscode.workspace.fs.readFile(uri);
	const image = sharp(input, {
		limitInputPixels: MAX_INPUT_PIXELS,
		failOn: 'error',
	});
	const meta = await image.metadata();
	if (!meta.width || !meta.height) { return undefined; }
	// Keep animated WebP/GIF playing: a static first-frame thumbnail would
	// silently change what the gallery shows.
	if (meta.pages !== undefined && meta.pages > 1) { return undefined; }
	const px = THUMBNAIL_PX[bucket];
	const resized = bucket === 'list'
		? image.rotate().resize({ width: px, height: px, fit: 'cover', position: 'center' })
		: image.rotate().resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true });
	return resized.webp({ quality: WEBP_QUALITY, alphaQuality: ALPHA_QUALITY }).toBuffer();
}

/* ------------------------------ store ------------------------------ */

type TCacheEntry = {
	path: string,
	size: number,
	mtime: number,
};

export class ThumbnailStore {
	private readonly rootPath: string;
	/** id:bucket -> cached file URI (bounded; the disk file is authoritative). */
	private readonly memory = new Map<string, vscode.Uri>();
	/** id:bucket -> in-flight generation. */
	private readonly inflight = new Map<string, Promise<vscode.Uri | undefined>>();
	/** id:bucket -> cancellation flag for the in-flight generation. */
	private readonly buildTokens = new Map<string, { cancelled: boolean }>();
	/** id:bucket -> cancelled decode a replacement must wait for before writing. */
	private readonly retired = new Map<string, Promise<vscode.Uri | undefined>>();
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	private tmpCounter = 0;
	/** Bumped by clear()/invalidate() so in-flight writes can be abandoned. */
	private generation = 0;

	constructor(context: vscode.ExtensionContext) {
		this.rootPath = vscode.Uri.joinPath(
			context.globalStorageUri,
			'thumbnails',
			THUMBNAIL_SCHEMA_VERSION,
		).fsPath;
	}

	/** Cache root; the gallery must keep it in localResourceRoots. */
	get rootUri() {
		return vscode.Uri.file(this.rootPath);
	}

	async getOrCreate(
		uri: vscode.Uri,
		sourceSize: number,
		bucket: TThumbnailBucket,
	): Promise<vscode.Uri | undefined> {
		if (sourceSize > MAX_SOURCE_BYTES) { return undefined; }
		const id = thumbnailId(uri);
		const memKey = `${id}:${bucket}`;
		const cached = this.memory.get(memKey);
		if (cached && await fileExists(cached.fsPath)) { return cached; }
		const pending = this.inflight.get(memKey);
		if (pending) { return pending; }
		const token = { cancelled: false };
		const previous = this.retired.get(memKey);
		const run = () => this.runLimited(() => this.build(uri, id, bucket, memKey, token));
		const start = previous
			? previous.catch(() => undefined).then(() => {
				if (this.retired.get(memKey) === previous) {
					this.retired.delete(memKey);
				}
				return run();
			})
			: run();
		const promise = start.finally(() => {
			// invalidate() may have replaced this entry with a fresh request;
			// only clear the map slot if it still belongs to this work.
			if (this.inflight.get(memKey) === promise) {
				this.inflight.delete(memKey);
				this.buildTokens.delete(memKey);
			}
		});
		this.inflight.set(memKey, promise);
		this.buildTokens.set(memKey, token);
		return promise;
	}

	private runLimited<T>(task: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const run = () => {
				this.active++;
				task().then(resolve, reject).finally(() => {
					this.active--;
					const next = this.waiters.shift();
					if (next) { next(); }
				});
			};
			if (this.active < GENERATION_CONCURRENCY) {
				run();
			} else {
				this.waiters.push(run);
			}
		});
	}

	private async build(
		uri: vscode.Uri,
		id: string,
		bucket: TThumbnailBucket,
		memKey: string,
		token: { cancelled: boolean },
	): Promise<vscode.Uri | undefined> {
		const directory = path.join(this.rootPath, id.slice(0, 2), id);
		const target = path.join(directory, `${bucket}.webp`);
		const generation = this.generation;
		if (token.cancelled) { return undefined; }
		try {
			// The listing may not have statted this file yet, so re-check the
			// byte cap here before the decoder reads it.
			const source = await vscode.workspace.fs.stat(uri);
			if (source.size > MAX_SOURCE_BYTES) { return undefined; }
			await fs.promises.mkdir(directory, { recursive: true });
			const buffer = await renderThumbnail(uri, bucket);
			if (!buffer || buffer.length === 0) { return undefined; }
			// The source changed (or the cache was cleared) while decoding;
			// do not resurrect a stale file.
			if (generation !== this.generation || token.cancelled) { return undefined; }
			const temporary = `${target}.${process.pid}.${this.tmpCounter++}.tmp`;
			await fs.promises.writeFile(temporary, buffer);
			await fs.promises.rename(temporary, target);
			// An invalidate() can land between the check above and the rename;
			// remove the just-written file instead of serving it as fresh.
			if (generation !== this.generation || token.cancelled) {
				await fs.promises.rm(target, { force: true }).catch(() => undefined);
				return undefined;
			}
			const fileUri = vscode.Uri.file(target);
			this.remember(memKey, fileUri);
			return fileUri;
		} catch {
			// Per-file failures (permissions, corrupt image, ENOSPC) fall back to
			// the original for this image; sharp load failures are cached in
			// loadSharp() and never retried in this session.
			return undefined;
		}
	}

	private remember(key: string, uri: vscode.Uri) {
		if (this.memory.size >= MEMORY_CACHE_LIMIT) { this.memory.clear(); }
		this.memory.set(key, uri);
	}

	/**
	 * Keep a cancelled decode around until it settles. A replacement for the
	 * same file waits for it, so the stale build cannot rename over the fresh
	 * file (or remove it) after the replacement has written.
	 */
	private retire(key: string, promise: Promise<vscode.Uri | undefined>) {
		this.retired.set(key, promise);
		void promise.finally(() => {
			if (this.retired.get(key) === promise) { this.retired.delete(key); }
		}).catch(() => undefined);
	}

	/** Remove the whole cache (user-facing command); generated files return on demand. */
	async clear() {
		this.generation++;
		this.memory.clear();
		// New requests must not join a decode started before the clear.
		for (const [key, promise] of this.inflight) { this.retire(key, promise); }
		for (const token of this.buildTokens.values()) { token.cancelled = true; }
		this.buildTokens.clear();
		this.inflight.clear();
		await fs.promises.rm(this.rootPath, { recursive: true, force: true }).catch(() => undefined);
	}

	/** Drop every cached size of a source that changed or was deleted. */
	async invalidate(uri: vscode.Uri) {
		const id = thumbnailId(uri);
		for (const bucket of ['grid', 'list'] as TThumbnailBucket[]) {
			const key = `${id}:${bucket}`;
			this.memory.delete(key);
			// Do not hand a new request the result of a decode that started
			// before this source changed.
			const pending = this.inflight.get(key);
			if (pending) { this.retire(key, pending); }
			const token = this.buildTokens.get(key);
			if (token) { token.cancelled = true; }
			this.buildTokens.delete(key);
			this.inflight.delete(key);
		}
		const directory = path.join(this.rootPath, id.slice(0, 2), id);
		await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined);
	}

	/**
	 * Age + LRU sweep. Runs off the activation path; failures are ignored so a
	 * read-only or full disk never breaks the gallery.
	 */
	async cleanup(maxBytes: number, maxAgeDays: number) {
		const now = Date.now();
		const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
		const files: TCacheEntry[] = [];
		await collectFiles(this.rootPath, files);
		let total = 0;
		let removed = 0;
		let bytesFreed = 0;
		const keep: TCacheEntry[] = [];
		for (const file of files) {
			const stale = now - file.mtime > maxAgeMs
				|| file.path.endsWith('.tmp');
			if (!stale) {
				total += file.size;
				keep.push(file);
				continue;
			}
			if (await removeFile(file.path)) {
				removed++;
				bytesFreed += file.size;
			}
		}
		keep.sort((a, b) => a.mtime - b.mtime);
		for (const file of keep) {
			if (total <= maxBytes) { break; }
			if (await removeFile(file.path)) {
				total -= file.size;
				removed++;
				bytesFreed += file.size;
			}
		}
		await removeEmptyDirectories(this.rootPath);
		return { removed, bytesFreed };
	}
}

async function fileExists(filePath: string) {
	try {
		const stat = await fs.promises.stat(filePath);
		return stat.isFile();
	} catch {
		return false;
	}
}

async function removeFile(filePath: string) {
	try {
		await fs.promises.rm(filePath, { force: true });
		return true;
	} catch {
		return false;
	}
}

async function collectFiles(directory: string, out: TCacheEntry[]) {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const fullPath = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			await collectFiles(fullPath, out);
			continue;
		}
		try {
			const stat = await fs.promises.stat(fullPath);
			if (!stat.isFile()) { continue; }
			// Temporary files older than an hour are leftovers from a crashed
			// write; newer ones may belong to another window.
			if (entry.name.endsWith('.tmp')
				&& Date.now() - stat.mtimeMs < TMP_MAX_AGE_MS) {
				continue;
			}
			out.push({ path: fullPath, size: stat.size, mtime: stat.mtimeMs });
		} catch {
			// Ignore entries that disappear while the sweep is running.
		}
	}
}

async function removeEmptyDirectories(directory: string) {
	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) { continue; }
		const fullPath = path.join(directory, entry.name);
		await removeEmptyDirectories(fullPath);
		try {
			const remaining = await fs.promises.readdir(fullPath);
			if (remaining.length === 0) { await fs.promises.rmdir(fullPath); }
		} catch {
			// Best effort: another panel may be writing into this directory.
		}
	}
}
