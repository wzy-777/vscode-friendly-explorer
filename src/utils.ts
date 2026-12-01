import path from 'path';
import vscode from 'vscode';
import crypto from 'crypto';
import { TImage, TImageGroup, TSubfolder, TFolder } from 'custom_typings';

export let packageJSON: any; // global variable
export function readPackageJSON(context: vscode.ExtensionContext) {
	packageJSON = context.extension.packageJSON;
}

export function getCwd() {
	if (!vscode.workspace.workspaceFolders) {
		let message = "Friendly File Explorer: Working folder not found, open a folder and try again";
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

export function getImageExtensions() {
	const pattern = packageJSON.contributes.customEditors[0].selector[0].filenamePattern;
	const regex = /(?<=\{)(.*?)(?=\})/g;
	const match = pattern.match(regex)[0];
	const imageExtensions: string[] = match.split(',');
	return imageExtensions;
}

export function getImageGlob() {
	const imageExtensions = getImageExtensions();
	const upperCase = imageExtensions.map(ext => ext.toUpperCase());
	return `**/*.{${[...imageExtensions, ...upperCase].join(',')}}`;
}

export function hash256(str: string, truncate = 16) {
	return 'H' + crypto.createHash('sha256').update(str).digest('hex').substring(0, truncate);
}

export function escapeHtml(value: unknown) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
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

/**
 * Stat entries with bounded concurrency and optional cancellation. Results are
 * delivered in batches (plus a final `done` batch) so callers can stream
 * metadata to the webview without flooding it with one message per file.
 */
export async function statAll(
	targets: TStatTarget[],
	onBatch: (results: TStatResult[], done: boolean) => void,
	options: { concurrency?: number, batchSize?: number, isCancelled?: () => boolean } = {},
) {
	const isCancelled = options.isCancelled ?? (() => false);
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
				stat = await vscode.workspace.fs.stat(target.uri);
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
 * Read the direct children (subfolders and supported images) of a folder.
 *
 * This only issues a single `readDirectory` call. size/mtime/ctime are left
 * empty (`statsLoaded: false`) so callers can paint immediately; hydrate them
 * in the background with `statAll()`.
 */
export async function readFolder(folderUri: vscode.Uri): Promise<TFolder> {
	const entries = await vscode.workspace.fs.readDirectory(folderUri);
	const imageExtensions = new Set(getImageExtensions().map(ext => ext.toLowerCase()));

	const images: TImage[] = [];
	const subfolders: TSubfolder[] = [];
	for (const [name, type] of entries) {
		const childUri = vscode.Uri.joinPath(folderUri, name);

		if (type & vscode.FileType.Directory) {
			subfolders.push({
				id: hash256(childUri.toString()),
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
		if (!imageExtensions.has(ext.toLowerCase())) { continue; }

		images.push({
			id: hash256(childUri.toString()),
			uri: childUri,
			name,
			ext,
			size: 0,
			mtime: 0,
			ctime: 0,
			statsLoaded: false,
		});
	}

	return {
		uri: folderUri,
		path: folderUri.path,
		name: getUriName(folderUri),
		images,
		subfolders,
	};
}

/**
 * Recursively collect supported images under `rootUri`, grouped by their
 * containing folder. Groups are returned in path order (images are sorted by
 * the sorter later). Like `readFolder()` this does not stat the images; the
 * caller hydrates size/mtime/ctime with `statAll()`.
 */
export async function readRecursiveGroups(
	rootUri: vscode.Uri,
	token?: vscode.CancellationToken,
): Promise<TImageGroup[]> {
	const imageUris = await vscode.workspace.findFiles(
		new vscode.RelativePattern(rootUri, getImageGlob()),
		undefined,
		undefined,
		token,
	);
	const groups = new Map<string, TImageGroup>();

	for (const imageUri of imageUris) {
		const folderUri = imageUri.with({
			path: path.posix.dirname(imageUri.path),
			query: '',
			fragment: '',
		});
		const folderId = hash256(folderUri.toString());
		let group = groups.get(folderId);
		if (!group) {
			group = {
				id: folderId,
				uri: folderUri,
				path: folderUri.path,
				name: getUriName(folderUri),
				images: [],
			};
			groups.set(folderId, group);
		}

		const name = path.posix.basename(imageUri.path);
		group.images.push({
			id: hash256(imageUri.toString()),
			uri: imageUri,
			name,
			ext: getExtension(name),
			size: 0,
			mtime: 0,
			ctime: 0,
			statsLoaded: false,
		});
	}

	return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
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

/** Display label for a group relative to the recursive root (root name for the root itself). */
export function getRelativeFolderLabel(rootUri: vscode.Uri, folderUri: vscode.Uri) {
	const relative = path.posix.relative(rootUri.path, folderUri.path);
	return relative || getUriName(folderUri);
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
