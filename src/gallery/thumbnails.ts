import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';

export type TThumbnailBucket = 'grid' | 'list';

/** Cache directory layout version. Prefer bumping DECODER_VERSION for render changes. */
export const THUMBNAIL_SCHEMA_VERSION = 'v1';
/** Decoder and output-spec revision; part of the cache filename, so changes miss old files. */
const DECODER_VERSION = 'sharp@0.35.6:r2';
/** Filesystem-safe token so a decoder upgrade misses old cache files. */
const DECODER_TOKEN = DECODER_VERSION.replace(/[^A-Za-z0-9._-]/g, '-');
export const GRID_THUMBNAIL_SIZES = [160, 192, 224, 256, 288, 320] as const;
export const LIST_THUMBNAIL_SIZES = [24, 32, 48, 64] as const;
export const DEFAULT_GRID_THUMBNAIL_PX = 256;
export const DEFAULT_LIST_THUMBNAIL_PX = 48;
const WEBP_QUALITY = 75;
const ALPHA_QUALITY = 80;
const MAX_INPUT_PIXELS = 50_000_000;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_THUMBNAIL_CONCURRENCY = 4;
export const MIN_THUMBNAIL_CONCURRENCY = 1;
export const MAX_THUMBNAIL_CONCURRENCY = 12;
const MEMORY_CACHE_LIMIT = 2000;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;

export type TThumbnailSizes = { gridPx: number, listPx: number };

/**
 * Snap a configured thumbnail size to the allowed tiers for its bucket.
 * Invalid values fall back to the default; arbitrary numbers snap to the
 * closest allowed tier (ties prefer the smaller tier).
 */
export function resolveThumbnailSize(bucket: TThumbnailBucket, value: unknown) {
	const allowed: readonly number[] = bucket === 'list'
		? LIST_THUMBNAIL_SIZES
		: GRID_THUMBNAIL_SIZES;
	const fallback = bucket === 'list'
		? DEFAULT_LIST_THUMBNAIL_PX
		: DEFAULT_GRID_THUMBNAIL_PX;
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return fallback;
	}
	let best = fallback;
	let bestDiff = Infinity;
	for (const option of allowed) {
		const diff = Math.abs(option - value);
		if (diff < bestDiff) {
			best = option;
			bestDiff = diff;
		}
	}
	return best;
}

/** Clamp the `fexp.thumbnails.concurrency` setting to a usable worker count. */
export function clampThumbnailConcurrency(value: unknown) {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return DEFAULT_THUMBNAIL_CONCURRENCY;
	}
	return Math.min(
		MAX_THUMBNAIL_CONCURRENCY,
		Math.max(MIN_THUMBNAIL_CONCURRENCY, Math.floor(value)),
	);
}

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

async function renderThumbnail(uri: vscode.Uri, px: number) {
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
	// Keep the complete image in both buckets: scale proportionally inside the
	// box (no center crop) and never enlarge sources smaller than the box.
	const resized = image.rotate().resize({
		width: px,
		height: px,
		fit: 'inside',
		withoutEnlargement: true,
	});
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
	/** id:bucket:px -> cached file URI (bounded; the disk file is authoritative). */
	private readonly memory = new Map<string, vscode.Uri>();
	/** id:bucket:px -> in-flight generation. */
	private readonly inflight = new Map<string, Promise<vscode.Uri | undefined>>();
	/** id:bucket:px -> cancellation flag for the in-flight generation. */
	private readonly buildTokens = new Map<string, { cancelled: boolean }>();
	/** id:bucket:px -> cancelled decode a replacement must wait for before writing. */
	private readonly retired = new Map<string, Promise<vscode.Uri | undefined>>();
	private active = 0;
	private concurrency: number;
	private sizes: TThumbnailSizes;
	private readonly waiters: Array<() => void> = [];
	private tmpCounter = 0;
	/** Bumped by clear()/invalidate() so in-flight writes can be abandoned. */
	private generation = 0;

	constructor(
		context: vscode.ExtensionContext,
		concurrency = DEFAULT_THUMBNAIL_CONCURRENCY,
		sizes: Partial<TThumbnailSizes> = {},
	) {
		this.rootPath = vscode.Uri.joinPath(
			context.globalStorageUri,
			'thumbnails',
			THUMBNAIL_SCHEMA_VERSION,
		).fsPath;
		this.concurrency = clampThumbnailConcurrency(concurrency);
		this.sizes = {
			gridPx: resolveThumbnailSize('grid', sizes.gridPx ?? DEFAULT_GRID_THUMBNAIL_PX),
			listPx: resolveThumbnailSize('list', sizes.listPx ?? DEFAULT_LIST_THUMBNAIL_PX),
		};
	}

	/** Apply a new `fexp.thumbnails.concurrency` value, draining queued work when raised. */
	setConcurrency(concurrency: number) {
		const next = clampThumbnailConcurrency(concurrency);
		if (next === this.concurrency) { return; }
		this.concurrency = next;
		this.pumpWaiters();
	}

	/** Apply new `fexp.thumbnails.gridPx` / `listPx` values. Old-size cache entries stay keyed by px. */
	setSizes(sizes: Partial<TThumbnailSizes>) {
		const next: TThumbnailSizes = {
			gridPx: sizes.gridPx === undefined
				? this.sizes.gridPx
				: resolveThumbnailSize('grid', sizes.gridPx),
			listPx: sizes.listPx === undefined
				? this.sizes.listPx
				: resolveThumbnailSize('list', sizes.listPx),
		};
		if (next.gridPx === this.sizes.gridPx && next.listPx === this.sizes.listPx) { return; }
		this.sizes = next;
	}

	private pxFor(bucket: TThumbnailBucket) {
		return bucket === 'list' ? this.sizes.listPx : this.sizes.gridPx;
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
		const px = this.pxFor(bucket);
		const memKey = `${id}:${bucket}:${px}`;
		const cached = this.memory.get(memKey);
		if (cached && await fileExists(cached.fsPath)) { return cached; }
		const pending = this.inflight.get(memKey);
		if (pending) { return pending; }
		const token = { cancelled: false };
		const previous = this.retired.get(memKey);
		const run = () => this.runLimited(() => this.build(uri, id, bucket, px, memKey, token));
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
					this.pumpWaiters();
				});
			};
			if (this.active < this.concurrency) {
				run();
			} else {
				this.waiters.push(run);
			}
		});
	}

	private pumpWaiters() {
		while (this.active < this.concurrency && this.waiters.length > 0) {
			const next = this.waiters.shift();
			if (!next) { return; }
			next();
		}
	}

	private async build(
		uri: vscode.Uri,
		id: string,
		bucket: TThumbnailBucket,
		px: number,
		memKey: string,
		token: { cancelled: boolean },
	): Promise<vscode.Uri | undefined> {
		const directory = path.join(this.rootPath, id.slice(0, 2), id);
		const generation = this.generation;
		if (token.cancelled) { return undefined; }
		try {
			// The listing may not have statted this file yet, so re-check the
			// byte cap here before the decoder reads it.
			const source = await vscode.workspace.fs.stat(uri);
			if (source.size > MAX_SOURCE_BYTES) { return undefined; }
			// The cache filename embeds the output size, source mtime/size and
			// decoder version, so a cache hit can only belong to the exact source
			// version and settings we just statted. Unknown (zero/non-finite)
			// mtimes are never reused.
			const target = path.join(directory, thumbnailFileName(bucket, px, source));
			const cached = await statFile(target);
			if (isReliableMtime(source.mtime)
				&& cached && cached.size > 0
				&& await touchFile(target)) {
				if (generation !== this.generation || token.cancelled) { return undefined; }
				const cachedUri = vscode.Uri.file(target);
				this.remember(memKey, cachedUri);
				return cachedUri;
			}
			await fs.promises.mkdir(directory, { recursive: true });
			const buffer = await renderThumbnail(uri, px);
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
		const prefix = `${id}:`;
		for (const key of [...this.memory.keys()]) {
			if (key.startsWith(prefix)) { this.memory.delete(key); }
		}
		// Do not hand a new request the result of a decode that started
		// before this source changed.
		for (const [key, pending] of [...this.inflight]) {
			if (!key.startsWith(prefix)) { continue; }
			this.retire(key, pending);
			this.inflight.delete(key);
		}
		for (const [key, token] of [...this.buildTokens]) {
			if (!key.startsWith(prefix)) { continue; }
			token.cancelled = true;
			this.buildTokens.delete(key);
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

function isReliableMtime(mtime: number) {
	return Number.isFinite(mtime) && mtime > 0;
}

/** Cache file name: bucket + output size + decoder version + exact source mtime/size. */
function thumbnailFileName(
	bucket: TThumbnailBucket,
	px: number,
	source: { mtime: number, size: number },
) {
	const mtime = Number.isFinite(source.mtime) ? source.mtime : 0;
	const size = Number.isFinite(source.size) ? source.size : 0;
	return `${bucket}-${px}.${DECODER_TOKEN}.m${mtime}s${size}.webp`;
}

/** Refresh mtime so cleanup() treats a cache hit as recently used. */
async function touchFile(filePath: string) {
	try {
		const now = new Date();
		await fs.promises.utimes(filePath, now, now);
		return true;
	} catch {
		return false;
	}
}

async function statFile(filePath: string) {
	try {
		const stat = await fs.promises.stat(filePath);
		return stat.isFile() ? stat : undefined;
	} catch {
		return undefined;
	}
}

async function fileExists(filePath: string) {
	return (await statFile(filePath)) !== undefined;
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
