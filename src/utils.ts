import path from 'path';
import vscode from 'vscode';
import crypto from 'crypto';
import { t } from './i18n';
import { TImage, TImageGroup, TSubfolder, TFolder } from 'custom_typings';

export let packageJSON: any; // global variable
export function readPackageJSON(context: vscode.ExtensionContext) {
	packageJSON = context.extension.packageJSON;
}

export function getCwd() {
	if (!vscode.workspace.workspaceFolders) {
		let message = t('utils.error.workingFolderNotFound');
		vscode.window.showErrorMessage(message);
		return '';
	}
	const cwd = vscode.workspace.workspaceFolders[0].uri.path;
	return cwd;
}

function getNonce() {
	let text = 'N';
	const possible = '0123456789ABCDEF';
	for (let i = 0; i < 16; i++) {
		text += possible.charAt(Math.floor(Math.random() * possible.length));
	}
	return text;
}
export const nonce = getNonce();

let cachedImageExtensions: string[] | undefined;

export function getImageExtensions() {
	if (cachedImageExtensions) { return cachedImageExtensions; }
	const pattern = packageJSON.contributes.customEditors[0].selector[0].filenamePattern;
	const regex = /(?<=\{)(.*?)(?=\})/g;
	const match = pattern.match(regex)[0];
	const extensions: string[] = match.split(',');
	cachedImageExtensions = extensions;
	return extensions;
}

/**
 * Normalize the workspace's files.exclude + search.exclude settings into simple
 * glob patterns. `workspace.findFiles` with no exclude only applies
 * files.exclude (and never .gitignore), so the recursive scan would otherwise
 * walk node_modules and build output. Brace/comma patterns are skipped because
 * they cannot be merged into the single exclude glob safely.
 */
export function getScanExcludePatterns(): string[] {
	const filesExclude = vscode.workspace.getConfiguration('files')
		.get<Record<string, boolean>>('exclude', {});
	const searchExclude = vscode.workspace.getConfiguration('search')
		.get<Record<string, boolean>>('exclude', {});
	const patterns = new Set<string>();

	for (const [pattern, enabled] of [...Object.entries(filesExclude), ...Object.entries(searchExclude)]) {
		if (!enabled) { continue; }
		const normalizedPattern = pattern.replace(/\/+$/, '');
		if (!normalizedPattern || /[{},]/.test(normalizedPattern)) { continue; }
		// A pattern without a slash matches at any depth. Excluding a folder
		// (`**/.git`, `**/node_modules`) prunes its contents in findFiles.
		patterns.add(normalizedPattern.includes('/') ? normalizedPattern : `**/${normalizedPattern}`);
	}
	return [...patterns];
}

/** Merge scan exclude patterns into the single glob `findFiles` accepts. */
export function buildScanExclude(patterns: readonly string[]) {
	if (patterns.length === 0) { return undefined; }
	const expanded = new Set<string>();
	for (const pattern of patterns) {
		expanded.add(pattern);
		// Also exclude the folder's contents explicitly; findFiles applies the
		// exclude to both files and folders, and patterns like `**/.git` are
		// primarily folder excludes.
		if (!pattern.endsWith('/**') && !pattern.endsWith('/*')) {
			expanded.add(`${pattern}/**`);
		}
	}
	const list = [...expanded];
	return list.length === 1 ? list[0] : `{${list.join(',')}}`;
}

const globRegExpCache = new Map<string, RegExp>();

function globToRegExp(pattern: string, caseInsensitive: boolean) {
	const key = `${caseInsensitive ? 'i' : 's'}:${pattern}`;
	const cached = globRegExpCache.get(key);
	if (cached) { return cached; }

	let source = '';
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === '*') {
			if (pattern[index + 1] === '*') {
				if (pattern[index + 2] === '/') {
					source += '(?:.*/)?';
					index += 2;
				} else {
					source += '.*';
					index += 1;
				}
			} else {
				source += '[^/]*';
			}
		} else if (char === '?') {
			source += '[^/]';
		} else {
			source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
		}
	}

	const regex = new RegExp(`^${source}$`, caseInsensitive ? 'i' : '');
	globRegExpCache.set(key, regex);
	return regex;
}

/** Whether a root-relative path (or one of its parent folders) is excluded. */
export function matchesScanExclude(relativePath: string, patterns: readonly string[]) {
	if (patterns.length === 0) { return false; }
	const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
	const candidates: string[] = [];
	let current = normalized;
	while (current) {
		candidates.push(current);
		const slash = current.lastIndexOf('/');
		if (slash < 0) { break; }
		current = current.slice(0, slash);
	}

	const caseInsensitive = hostIsWindows();
	return patterns.some(pattern => {
		const regex = globToRegExp(pattern, caseInsensitive);
		return candidates.some(candidate => regex.test(candidate));
	});
}

/**
 * Entries are identified by a SHA-256 prefix of their URI, which makes id
 * hashing run once per entry on every refresh. It is a pure function, so cache
 * results; the bounded cache is cleared as a whole instead of tracking LRU.
 */
const HASH_CACHE_LIMIT = 100_000;
const hashCache = new Map<string, string>();

export function hash256(str: string, truncate = 16) {
	const key = `${truncate}|${str}`;
	const cached = hashCache.get(key);
	if (cached !== undefined) { return cached; }
	const id = 'H' + crypto.createHash('sha256').update(str).digest('hex').substring(0, truncate);
	if (hashCache.size >= HASH_CACHE_LIMIT) { hashCache.clear(); }
	hashCache.set(key, id);
	return id;
}

export function escapeHtml(value: unknown) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** A human readable absolute path for display, e.g. `C:\Users\me` or `/home/me`. */
export function getDisplayPath(uri: vscode.Uri) {
	if (uri.scheme === 'file' && uri.authority) {
		const rest = uri.path.replace(/\//g, '\\').replace(/\\+$/, '');
		return `\\\\${uri.authority}${rest}`;
	}
	if (uri.scheme === 'file') {
		const drive = /^\/([a-zA-Z]):(.*)$/.exec(uri.path);
		if (drive) {
			const driveLetter = drive[1].toUpperCase();
			const rest = drive[2].replace(/\//g, '\\').replace(/\\+$/, '');
			return `${driveLetter}:${rest || '\\'}`;
		}
	}
	return uri.path || '/';
}

function hostPlatform() {
	return typeof process !== 'undefined' ? process.platform : '';
}

function hostIsWindows() {
	return hostPlatform() === 'win32';
}

/**
 * Native absolute path for pasting into a terminal. `fsPath` decodes
 * percent-escapes and uses the host's separators, so a remote extension host
 * yields the path that exists on that machine (POSIX, Windows drive, or UNC).
 */
export function getAbsolutePath(uri: vscode.Uri) {
	if (uri.scheme !== 'file') { return getDisplayPath(uri); }
	const fsPath = uri.fsPath;
	// A bare "c:" is drive-relative, not the drive root: Uri.fsPath drops the
	// trailing separator for URIs such as file:///c: (which can come from a
	// dirname() of a file directly under a drive root).
	return hostIsWindows() && /^[a-zA-Z]:$/.test(fsPath) ? `${fsPath}\\` : fsPath;
}

/**
 * Native path of `uri` relative to the gallery's current `rootUri` ("." for the
 * root itself). Windows file URIs use backslashes, matching VS Code's
 * "Copy Relative Path". Items outside the root fall back to an absolute path.
 */
export function getRelativePath(rootUri: vscode.Uri, uri: vscode.Uri) {
	if (!isEqualOrParentUri(uri, rootUri)) { return getAbsolutePath(uri); }
	const windows = uri.scheme === 'file' && hostIsWindows();
	const native = (value: vscode.Uri) => {
		const valuePath = value.scheme === 'file' ? value.fsPath : value.path;
		// Windows fsPath separates segments with "\"; on POSIX (and virtual
		// schemes) "\" is a legal filename character and must be preserved.
		return windows ? valuePath.replace(/\\/g, '/') : valuePath;
	};
	const relative = relativeFolderLabel(native(rootUri), native(uri), windows);
	if (!relative) { return '.'; }
	return windows ? relative.replace(/\//g, '\\') : relative;
}

/** Whether `uri` lives on the host's Windows file system (and needs Windows name rules). */
export function isWindowsFileUri(uri: vscode.Uri, platform = hostPlatform()) {
	return uri.scheme === 'file' && platform === 'win32';
}

/**
 * Canonical URI text for item identity. Windows drive letters and path casing
 * are case-insensitive, and VS Code can report the same path with different
 * casing (workspace root `/D:/...` vs `findFiles` `/d:/...`), so listing IDs
 * and clipboard matching must use one normalized form.
 *
 * Lowercase the decoded path rather than `toString()`: `toString()` percent-
 * encodes non-ASCII characters, so `%C3%9C` (Ü) and `%C3%BC` (ü) would keep
 * different keys even though Windows treats them as the same name.
 */
export function itemUriKey(uri: vscode.Uri, platform = hostPlatform()) {
	if (!isWindowsFileUri(uri, platform)) { return uri.toString(); }
	return uri.with({
		authority: uri.authority.toLowerCase(),
		path: uri.path.toLowerCase(),
		query: (uri.query ?? '').toLowerCase(),
		fragment: (uri.fragment ?? '').toLowerCase(),
	}).toString();
}

/** Stable listing ID for an item URI, shared by every view and tab. */
export function itemId(uri: vscode.Uri, platform = hostPlatform()) {
	return hash256(itemUriKey(uri, platform));
}

/**
 * Whether a folder listing is a safe substitute for per-item `stat` conflict
 * checks. macOS file systems commonly fold case and normalize Unicode, and
 * virtual file systems have provider-specific semantics, so both keep the
 * stat path. Linux compares names byte-for-byte; Windows is handled by
 * `fileNameKey()`.
 */
export function canSnapshotFolderNames(folder: vscode.Uri) {
	if (folder.scheme !== 'file') { return false; }
	return typeof process !== 'undefined'
		&& (process.platform === 'win32' || process.platform === 'linux');
}

/**
 * Key used to compare an entry name inside `folder`. Windows compares names
 * case-insensitively (including non-ASCII letters). macOS file systems are
 * normally case-insensitive and Unicode-normalization-insensitive, so fold
 * both here; over-reporting a conflict on a case-sensitive volume is safe,
 * while letting two names collide at the destination can overwrite a file.
 */
export function fileNameKey(
	folder: vscode.Uri,
	name: string,
	platform = hostPlatform(),
) {
	if (folder.scheme !== 'file') { return name; }
	if (platform === 'win32') { return name.toLowerCase(); }
	if (platform === 'darwin') { return name.normalize('NFC').toLowerCase(); }
	return name;
}

/**
 * The broadest resource root that lets the webview load `uri` (and anything the
 * gallery can navigate to below it) without changing `localResourceRoots`
 * later. Changing webview options at runtime makes VS Code reload the whole
 * webview document, so pre-including the drive/share root keeps Up navigation
 * and path jumps inside it reload-free.
 *
 * On Windows `file:///` is the current-drive root (`\`), which VS Code does NOT
 * treat as a parent of drive-lettered paths (`c:\…`). Non-file schemes (virtual
 * workspaces) are left exact for the same reason: older VS Code versions check
 * localResourceRoots by fsPath prefix. Exact roots are always safe.
 */
export function getResourceAnchor(uri: vscode.Uri) {
	if (uri.scheme === 'file') {
		if (uri.authority) {
			// UNC share root: file://server/share
			const share = uri.path.split('/').filter(Boolean)[0];
			return uri.with({ path: share ? `/${share}` : '/', query: '', fragment: '' });
		}
		const drive = /^\/([a-zA-Z]):/.exec(uri.path);
		if (drive) {
			// Windows drive letters are case-insensitive; normalize so anchors
			// from typed (uppercase) paths match restored workspace roots.
			return uri.with({ path: `/${drive[1].toLowerCase()}:/`, query: '', fragment: '' });
		}
		// Drive-less file path on Windows: keep it exact; `/` is not a valid
		// parent for drive paths there.
		return hostIsWindows() ? uri : uri.with({ path: '/', query: '', fragment: '' });
	}
	return uri;
}

/** Whether `uri` is `parent` itself or lives inside that folder. */
export function isEqualOrParentUri(uri: vscode.Uri, parent: vscode.Uri) {
	if (uri.scheme !== parent.scheme) { return false; }
	const sameAuthority = uri.scheme === 'file' && hostIsWindows()
		? uri.authority.toLowerCase() === parent.authority.toLowerCase()
		: uri.authority === parent.authority;
	if (!sameAuthority) { return false; }

	// VS Code's own webview containment converts file URIs to native fs paths,
	// where `file:///` is `\` on Windows and does not contain `c:\…`. Match that
	// behavior (case-insensitively) so we never prune a needed root.
	if (uri.scheme === 'file' && hostIsWindows()) {
		const normalize = (resource: vscode.Uri) =>
			resource.fsPath.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
		const parentFsPath = normalize(parent);
		if (!parentFsPath) { return false; }
		const uriFsPath = normalize(uri);
		return uriFsPath === parentFsPath || uriFsPath.startsWith(parentFsPath + '\\');
	}

	// URI paths are separated by "/" only. A backslash is a legal filename
	// character on POSIX, so trimming it here would misjudge folders whose
	// name ends with one.
	const parentPath = parent.path.replace(/\/+$/, '');
	if (!parentPath) { return true; }
	const uriPath = uri.path.replace(/\/+$/, '');
	return uriPath === parentPath || uriPath.startsWith(parentPath + '/');
}

/**
 * Whether two URIs designate the same folder. Two-way containment also
 * normalizes trailing slashes and Windows drive-letter/UNC casing, and is the
 * guard used to refuse renaming or deleting the folder open in the gallery.
 */
export function isSameFolderUri(first: vscode.Uri, second: vscode.Uri) {
	return isEqualOrParentUri(first, second) && isEqualOrParentUri(second, first);
}

function normalizePosixPath(input: string) {
	const normalized = path.posix.normalize(input);
	// Keep a trailing slash on drive roots ("/c:") so Uri.path stays `file:///c:/`.
	return /^\/[a-zA-Z]:$/.test(normalized) ? normalized + '/' : normalized;
}

/**
 * The containing folder path of `filePath`, normalized the same way group
 * URIs are built. In particular a drive root stays "/c:/" instead of the
 * drive-relative "/c". Shared by readRecursiveGroups() and the move/reuse
 * checks that compare folder paths.
 */
export function getParentFolderPath(filePath: string) {
	return normalizePosixPath(path.posix.dirname(filePath));
}

/**
 * Turn user input from the toolbar path box into a folder URI.
 * Accepts absolute OS paths (`C:\photos`, `/home/me/photos`, `\\server\share`),
 * explicit URIs (`file:///…`) and paths relative to `rootUri`.
 */
export function resolveFolderPath(rootUri: vscode.Uri, input: string): vscode.Uri | undefined {
	let value = input.trim();
	if (value.length >= 2) {
		const first = value.charAt(0);
		const last = value.charAt(value.length - 1);
		if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
			value = value.slice(1, -1).trim();
		}
	}
	if (!value) { return undefined; }

	// An explicit URI such as file:///c:/photos.
	if (/^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//.test(value)) {
		try {
			// Lenient parsing accepts pasted URIs with unencoded spaces.
			return vscode.Uri.parse(value, false);
		} catch {
			return undefined;
		}
	}

	const windows = hostIsWindows();
	const looksLikeWindowsPath = /^[a-zA-Z]:(?:[\\/]|$)/.test(value)
		|| /^\\\\/.test(value)
		// `//server/share` is a UNC path on Windows only; on POSIX it is a
		// normal (double-slash) path.
		|| (windows && rootUri.scheme === 'file' && /^\/\/[^/]/.test(value));
	if (looksLikeWindowsPath) {
		if (rootUri.scheme !== 'file' || !windows) { return undefined; }
		// A server without a share (`\\server`, `//server`) is not a browseable
		// folder; Uri.file would silently turn it into <current-drive>:\server.
		if (/^(?:\\\\|\/\/)[^\\/]+[\\/]*$/.test(value)) { return undefined; }
		// A bare "C:" is drive-relative; make it the drive root.
		const candidate = /^[a-zA-Z]:$/.test(value) ? `${value}\\` : value;
		// win32.normalize also converts forward-slash UNC input ("//server/share").
		return vscode.Uri.file(path.win32.normalize(candidate));
	}

	const absoluteInput = normalizePosixPath(value.replace(/\\/g, '/'));
	let resolvedPath = absoluteInput.startsWith('/')
		? absoluteInput
		: normalizePosixPath(path.posix.join(rootUri.path, absoluteInput));

	// On Windows a leading-slash path is relative to the current drive:
	// `/Users` means `C:\Users` and `..` at `C:\` collapses to `/` = `C:\`.
	if (windows && rootUri.scheme === 'file' && !rootUri.authority
		&& !/^\/[a-zA-Z]:/.test(resolvedPath)) {
		const drive = /^\/([a-zA-Z]):/.exec(rootUri.path);
		if (drive) { resolvedPath = `/${drive[1]}:${resolvedPath}`; }
	}
	return rootUri.with({ path: resolvedPath, query: '', fragment: '' });
}

/**
 * Validate a user-entered folder name; returns an error message or undefined.
 * Windows-only rules apply when the target is a Windows file URI (not merely
 * because the extension host runs on Windows).
 */
export function validateFolderName(value: string, windowsRules = hostIsWindows()) {
	const name = value.trim();
	if (!name) { return t('utils.error.nameEmpty'); }
	if (name === "." || name === "..") { return t('utils.error.nameInvalid'); }
	if (/[\\/]/.test(name)) { return t('utils.error.namePathSeparators'); }
	if (/[\u0000-\u001f]/.test(name)) { return t('utils.error.nameControlChars'); }

	if (windowsRules) {
		if (/[<>:"|?*]/.test(name)) { return t('utils.error.nameWindowsChars'); }
		if (/[. ]$/.test(name)) { return t('utils.error.nameTrailing'); }
		if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
			return t('utils.error.nameReserved');
		}
	}
	return undefined;
}

/**
 * Run `fn` for every item with at most `limit` calls in flight.
 * Results keep the input order; `fn` is responsible for catching its errors.
 */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) { return []; }
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async () => {
		while (true) {
			const index = nextIndex++;
			if (index >= items.length) { return; }
			results[index] = await fn(items[index], index);
		}
	};
	const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
	await Promise.all(Array.from({ length: workers }, () => worker()));
	return results;
}

/** A human readable name for a folder URI, e.g. "photos" or "c:". */
export function getUriName(uri: vscode.Uri) {
	// Uri.path is already percent-decoded; do not decode it again.
	const trimmed = uri.path.replace(/[\\/]+$/, '');
	const basename = path.posix.basename(trimmed);
	return basename || trimmed || '/';
}

/** The parent of a folder URI, or undefined at the file system root. */
export function getParentUri(uri: vscode.Uri): vscode.Uri | undefined {
	const trimmed = uri.path.replace(/[\\/]+$/, '');
	if (!trimmed || trimmed === '/') { return undefined; }

	// UNC share root, e.g. file://server/share (no listable parent).
	if (uri.scheme === 'file' && uri.authority && trimmed.indexOf('/', 1) === -1) {
		return undefined;
	}
	// Drive root, e.g. /c: (only meaningful for local file URIs).
	if (uri.scheme === 'file' && !uri.authority && /^\/[a-zA-Z]:$/.test(trimmed)) {
		return undefined;
	}

	let parentPath = path.posix.dirname(trimmed);
	if (!parentPath || parentPath === '.' || parentPath === trimmed) { return undefined; }
	if (/^\/[a-zA-Z]:$/.test(parentPath)) { parentPath += '/'; }
	else if (!parentPath.startsWith('/')) { parentPath = '/' + parentPath; }

	return uri.with({ path: parentPath, query: '', fragment: '' });
}

function getExtension(filename: string) {
	const dotIndex = filename.lastIndexOf('.');
	return dotIndex > 0 ? filename.slice(dotIndex + 1).toUpperCase() : '';
}

export type TStatTarget = {
	/** Stable id of the TImage / TSubfolder this stat belongs to. */
	id: string,
	kind: "image" | "folder",
	uri: vscode.Uri,
};

export type TStatResult = {
	id: string,
	kind: "image" | "folder",
	stat?: vscode.FileStat, // undefined when the entry disappeared or could not be read
};

/** Read one entry's metadata; resolves to undefined when it disappeared. */
export type TStatFn = (uri: vscode.Uri) => Promise<vscode.FileStat | undefined>;

/**
 * Stat entries with bounded concurrency and optional cancellation. Results are
 * delivered in batches (plus a final `done` batch) so callers can stream
 * metadata to the webview without flooding it with one message per file.
 */
export async function statAll(
	targets: TStatTarget[],
	onBatch: (results: TStatResult[], done: boolean) => void,
	options: {
		concurrency?: number,
		batchSize?: number,
		isCancelled?: () => boolean,
		/** Optional faster stat (e.g. Node fs on a trusted local/remote host). */
		stat?: TStatFn,
	} = {},
) {
	const isCancelled = options.isCancelled ?? (() => false);
	const statFn = options.stat ?? (async (uri: vscode.Uri) => vscode.workspace.fs.stat(uri));
	if (targets.length === 0) {
		onBatch([], true);
		return;
	}

	const concurrency = Math.max(1, Math.min(options.concurrency ?? 32, targets.length));
	const batchSize = Math.max(1, options.batchSize ?? 200);
	let nextIndex = 0;
	let cancelled = false;
	let batch: TStatResult[] = [];

	const flush = (done: boolean) => {
		if (batch.length === 0 && !done) { return; }
		const results = batch;
		batch = [];
		onBatch(results, done);
	};

	const worker = async () => {
		while (!cancelled) {
			if (isCancelled()) { cancelled = true; return; }
			const index = nextIndex++;
			if (index >= targets.length) { return; }
			const target = targets[index];
			let stat: vscode.FileStat | undefined;
			try {
				stat = await statFn(target.uri);
			} catch {
				stat = undefined; // the entry may have disappeared while scanning
			}
			if (isCancelled()) { cancelled = true; return; }
			batch.push({ id: target.id, kind: target.kind, stat });
			if (batch.length >= batchSize) { flush(false); }
		}
	};

	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	if (!cancelled && !isCancelled()) { flush(true); }
}

/**
 * Read the direct children (subfolders and all files) of a folder.
 *
 * This only issues a single `readDirectory` call. size/mtime/ctime are left
 * empty (`statsLoaded: false`) so callers can paint immediately; hydrate them
 * in the background with `statAll()`. Each file entry's `isImage` decides
 * whether the webview renders a thumbnail or a file-type icon.
 */
export async function readFolder(folderUri: vscode.Uri): Promise<TFolder> {
	const entries = await vscode.workspace.fs.readDirectory(folderUri);
	const imageExtensions = new Set(getImageExtensions().map(ext => ext.toLowerCase()));

	const files: TImage[] = [];
	const subfolders: TSubfolder[] = [];
	for (const [name, type] of entries) {
		const childUri = vscode.Uri.joinPath(folderUri, name);

		if (type & vscode.FileType.Directory) {
			subfolders.push({
				id: itemId(childUri),
				uri: childUri,
				name,
				mtime: 0,
				ctime: 0,
				statsLoaded: false,
			});
			continue;
		}

		if (!(type & vscode.FileType.File)) { continue; }

		const ext = getExtension(name);
		files.push({
			id: itemId(childUri),
			uri: childUri,
			name,
			ext,
			size: 0,
			mtime: 0,
			ctime: 0,
			statsLoaded: false,
			isImage: imageExtensions.has(ext.toLowerCase()),
		});
	}

	return {
		uri: folderUri,
		path: folderUri.path,
		name: getUriName(folderUri),
		images: files,
		subfolders,
	};
}

/** Default collation; same ordering as the argument-less localeCompare(). */
const pathCollator = new Intl.Collator();

export type TRecursiveScanOptions = {
	/**
	 * Include folders that contain no files directly as groups with zero
	 * images (empty folders and intermediate folders). Defaults to false,
	 * matching the original "only folders with files" listing.
	 */
	includeEmptyFolders?: boolean;
};

/** Bounded parallelism for the optional empty-folder directory walk. */
const FOLDER_SCAN_CONCURRENCY = 16;

function folderPathKey(rootUri: vscode.Uri, folderPath: string) {
	return isWindowsFileUri(rootUri) ? folderPath.toLowerCase() : folderPath;
}

function isExcludedFolder(relativePath: string, patterns: readonly string[]) {
	return matchesScanExclude(relativePath, patterns)
		|| matchesScanExclude(`${relativePath}/`, patterns);
}

/**
 * Walk every folder below `rootUri` and create empty groups for folders that
 * `findFiles` did not report (it returns files only). Excluded folders are
 * pruned with the same patterns passed to `findFiles`; symlinked directories
 * are listed if they are visible but not traversed (avoids cycles).
 */
async function collectFolderGroups(
	rootUri: vscode.Uri,
	existingGroups: readonly TImageGroup[],
	excludePatterns: readonly string[],
	token?: vscode.CancellationToken,
): Promise<TImageGroup[]> {
	const known = new Set(existingGroups.map(group => folderPathKey(rootUri, group.path)));
	const discovered: TImageGroup[] = [];
	let frontier: Array<{ uri: vscode.Uri, relative: string }> = [
		{ uri: rootUri, relative: '' },
	];
	const isCancelled = () => token?.isCancellationRequested === true;

	while (frontier.length > 0 && !isCancelled()) {
		const level = frontier;
		frontier = [];
		const results = await mapConcurrent(level, FOLDER_SCAN_CONCURRENCY, async parent => {
			// mapConcurrent keeps dispatching every item of the level, so bail
			// out per item without touching the file system once cancelled.
			if (isCancelled()) { return []; }
			let entries: [string, vscode.FileType][];
			try {
				entries = await vscode.workspace.fs.readDirectory(parent.uri);
			} catch {
				// A disappeared or unreadable folder contributes no groups; any
				// files findFiles already returned for it keep their own group.
				return [];
			}
			if (isCancelled()) { return []; }
			const children: Array<{ uri: vscode.Uri, relative: string }> = [];
			for (const [name, type] of entries) {
				if (isCancelled()) { return children; }
				if ((type & vscode.FileType.Directory) === 0) { continue; }
				const relative = parent.relative ? `${parent.relative}/${name}` : name;
				if (isExcludedFolder(relative, excludePatterns)) { continue; }
				const uri = vscode.Uri.joinPath(parent.uri, name);
				const key = folderPathKey(rootUri, uri.path);
				if (!known.has(key)) {
					known.add(key);
					discovered.push({
						id: itemId(uri),
						uri,
						path: uri.path,
						name,
						mtime: 0,
						ctime: 0,
						statsLoaded: false,
						images: [],
					});
				}
				if ((type & vscode.FileType.SymbolicLink) === 0) {
					children.push({ uri, relative });
				}
			}
			return children;
		});
		if (isCancelled()) { break; }
		for (const children of results) {
			for (const child of children) { frontier.push(child); }
		}
	}
	return discovered;
}

/**
 * Recursively collect all files under `rootUri`, grouped by their containing
 * folder. Groups are returned in path order (files are sorted by the sorter
 * later). Like `readFolder()` this does not stat the files; the caller
 * hydrates size/mtime/ctime with `statAll()`.
 *
 * With `options.includeEmptyFolders`, folders without direct files are added
 * as groups with no images.
 */
export async function readRecursiveGroups(
	rootUri: vscode.Uri,
	token?: vscode.CancellationToken,
	options?: TRecursiveScanOptions,
): Promise<TImageGroup[]> {
	// `findFiles` only returns files (not folders). Pass files.exclude +
	// search.exclude explicitly: with no exclude it would only apply
	// files.exclude (and never search.exclude/.gitignore), walking node_modules.
	const excludePatterns = getScanExcludePatterns();
	const fileUris = await vscode.workspace.findFiles(
		new vscode.RelativePattern(rootUri, '**/*'),
		buildScanExclude(excludePatterns),
		undefined,
		token,
	);
	const imageExtensions = new Set(getImageExtensions().map(ext => ext.toLowerCase()));
	// Index by normalized parent path: every file in one folder shares the same
	// folder URI/id, so it is built and hashed once instead of per file.
	const groups = new Map<string, TImageGroup>();

	for (const fileUri of fileUris) {
		// getParentFolderPath() keeps the trailing slash on a drive root:
		// dirname("/c:/notes.png") is "/c:", and Uri.fsPath would turn that
		// into the drive-relative "c:" instead of the drive root "c:\".
		const parentPath = getParentFolderPath(fileUri.path);
		let group = groups.get(parentPath);
		if (!group) {
			const folderUri = fileUri.with({
				path: parentPath,
				query: '',
				fragment: '',
			});
			group = {
				id: itemId(folderUri),
				uri: folderUri,
				path: folderUri.path,
				name: getUriName(folderUri),
				mtime: 0,
				ctime: 0,
				statsLoaded: false,
				images: [],
			};
			groups.set(parentPath, group);
		}

		const name = path.posix.basename(fileUri.path);
		const ext = getExtension(name);
		group.images.push({
			id: itemId(fileUri),
			uri: fileUri,
			name,
			ext,
			size: 0,
			mtime: 0,
			ctime: 0,
			statsLoaded: false,
			isImage: imageExtensions.has(ext.toLowerCase()),
		});
	}

	const allGroups = [...groups.values()];
	if (options?.includeEmptyFolders) {
		allGroups.push(...await collectFolderGroups(rootUri, allGroups, excludePatterns, token));
	}
	return allGroups.sort((a, b) => pathCollator.compare(a.path, b.path));
}

/** A TFolder with no direct contents; the recursive view only needs its root name/path. */
export function createFolderStub(uri: vscode.Uri): TFolder {
	return {
		uri,
		path: uri.path,
		name: getUriName(uri),
		images: [],
		subfolders: [],
	};
}

/**
 * Relative label for a folder under `rootPath` ("" for the root itself).
 *
 * `path.posix.relative` is case-sensitive, but VS Code can report the
 * workspace folder with an upper-case drive letter (`/D:/...`) while
 * `findFiles` normalizes descendants to lower case (`/d:/...`). Comparing the
 * prefix ourselves (case-insensitively on Windows) avoids recursive group
 * labels such as "../../../d:/datasets/...".
 */
export function relativeFolderLabel(
	rootPath: string,
	folderPath: string,
	caseInsensitive = process.platform === "win32",
) {
	const stripTrailingSlash = (value: string) => value.replace(/\/+$/, "");
	const root = stripTrailingSlash(rootPath);
	const folder = stripTrailingSlash(folderPath);
	// Compare segment by segment instead of lowercasing whole strings and
	// slicing by the lowercased prefix length: toLowerCase() can change a
	// string's length (e.g. "İ" becomes two code units), which used to cut
	// characters off the relative path.
	const rootSegments = root.split("/");
	const folderSegments = folder.split("/");
	const normalize = (segment: string) => caseInsensitive ? segment.toLowerCase() : segment;
	let common = 0;
	while (common < rootSegments.length && common < folderSegments.length
		&& normalize(rootSegments[common]) === normalize(folderSegments[common])) {
		common++;
	}
	if (common === rootSegments.length) {
		return folderSegments.slice(common).join("/");
	}
	return path.posix.relative(root, folder);
}

/** Display label for a group relative to the recursive root (root name for the root itself). */
export function getRelativeFolderLabel(rootUri: vscode.Uri, folderUri: vscode.Uri) {
	return relativeFolderLabel(rootUri.path, folderUri.path) || getUriName(folderUri);
}

export function getImageSizeStat(images: TImage[]) {
	const sizes = images.map(image => image.size);
	const count = sizes.length;
	const sum = (a: number, b: number) => a + b;
	const mean = (count > 0) ? sizes.reduce(sum, 0) / count : 0;
	const std = (count > 1) ? Math.sqrt(sizes.map(x => Math.pow(x - mean, 2)).reduce(sum, 0) / count) : 0;

	return {
		count,
		mean: Math.round(mean),
		std: Math.round(std),
	};
}
