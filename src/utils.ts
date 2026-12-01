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

/** Read the direct children (subfolders and supported images) of a folder. */
export async function readFolder(folderUri: vscode.Uri): Promise<TFolder> {
	const entries = await vscode.workspace.fs.readDirectory(folderUri);
	const imageExtensions = new Set(getImageExtensions().map(ext => ext.toLowerCase()));

	const images: TImage[] = [];
	const subfolders: TSubfolder[] = [];
	await Promise.all(entries.map(async ([name, type]) => {
		const childUri = vscode.Uri.joinPath(folderUri, name);

		if (type & vscode.FileType.Directory) {
			let stat: vscode.FileStat | undefined;
			try {
				stat = await vscode.workspace.fs.stat(childUri);
			} catch {
				// the folder may have disappeared while scanning
			}
			subfolders.push({
				id: hash256(childUri.toString()),
				uri: childUri,
				name,
				mtime: stat?.mtime ?? 0,
				ctime: stat?.ctime ?? 0,
			});
			return;
		}

		if (!(type & vscode.FileType.File)) { return; }

		const ext = getExtension(name);
		if (!imageExtensions.has(ext.toLowerCase())) { return; }

		let stat: vscode.FileStat;
		try {
			stat = await vscode.workspace.fs.stat(childUri);
		} catch {
			return; // the file may have disappeared while scanning
		}
		images.push({
			id: hash256(childUri.toString()),
			uri: childUri,
			name,
			ext,
			size: stat.size,
			mtime: stat.mtime,
			ctime: stat.ctime,
			status: "",
		});
	}));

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
 * the sorter later).
 */
export async function readRecursiveGroups(rootUri: vscode.Uri): Promise<TImageGroup[]> {
	const imageUris = await vscode.workspace.findFiles(
		new vscode.RelativePattern(rootUri, getImageGlob())
	);
	const groups = new Map<string, TImageGroup>();

	await Promise.all(imageUris.map(async imageUri => {
		let stat: vscode.FileStat;
		try {
			stat = await vscode.workspace.fs.stat(imageUri);
		} catch {
			return; // the image may have disappeared while scanning
		}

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
			size: stat.size,
			mtime: stat.mtime,
			ctime: stat.ctime,
			status: "",
		});
	}));

	return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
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
