import * as vscode from 'vscode';

type TNodeFs = typeof import('fs');

let cached: TNodeFs | null | undefined;

/**
 * Node's fs module, loaded lazily so a web extension host (where Node built-ins
 * are unavailable) fails closed instead of breaking activation.
 */
function getNodeFs(): TNodeFs | undefined {
	if (cached !== undefined) { return cached ?? undefined; }
	try {
		cached = require('fs') as TNodeFs;
	} catch {
		cached = null;
	}
	return cached ?? undefined;
}

/** Both URIs must be native file paths; virtual file systems stay on workspace.fs. */
function isNativeFileUri(uri: vscode.Uri) {
	return uri.scheme === 'file' && !!uri.fsPath;
}

/**
 * Probe that `workspace.fs` and Node fs see the same resource. This is true for
 * a normal local window and for a remote extension host (which runs on the
 * remote machine), but false when VS Code is forced to run this workspace
 * extension on the UI side — Node fs would then target a different machine.
 * The mtime check makes a coincidental same-path match extremely unlikely.
 */
export async function canUseFastFileOperations(target: vscode.Uri): Promise<boolean> {
	if (!isNativeFileUri(target)) { return false; }
	const fs = getNodeFs();
	if (!fs) { return false; }
	try {
		const [workspaceStat, nodeStat] = await Promise.all([
			vscode.workspace.fs.stat(target),
			fs.promises.stat(target.fsPath),
		]);
		const workspaceIsDirectory = (workspaceStat.type & vscode.FileType.Directory) !== 0;
		if (workspaceIsDirectory !== nodeStat.isDirectory()) { return false; }
		if (!workspaceIsDirectory && !nodeStat.isFile()) { return false; }
		return Math.abs(workspaceStat.mtime - nodeStat.mtimeMs) <= 2000;
	} catch {
		return false;
	}
}

/**
 * Canonical file URI with symlinks/junctions resolved, or undefined when the
 * path cannot be resolved through Node fs. Only call this after
 * `canUseFastFileOperations()` confirmed Node fs and `workspace.fs` see the
 * same resource (a UI-side extension host would resolve local paths instead
 * of the remote ones).
 */
export async function fastRealpath(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
	if (!isNativeFileUri(uri)) { return undefined; }
	const fs = getNodeFs();
	if (!fs) { return undefined; }
	try {
		const real = await fs.promises.realpath(uri.fsPath);
		return vscode.Uri.file(real);
	} catch {
		return undefined;
	}
}

/**
 * Metadata for one entry through Node fs. Only safe after
 * `canUseFastFileOperations()` confirmed Node fs and `workspace.fs` see the
 * same resource; callers must fall back to `workspace.fs.stat` when this
 * resolves to undefined. Field semantics match VS Code's disk provider
 * (integer millisecond mtime/ctime).
 *
 * VS Code's `FileStat.ctime` is the creation time and its disk provider reads
 * `stat.birthtime`; Node's `stat.ctime` is the inode change time and must not
 * be used here.
 */
export async function fastStat(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
	if (!isNativeFileUri(uri)) { return undefined; }
	const fs = getNodeFs();
	if (!fs) { return undefined; }
	try {
		const stat = await fs.promises.stat(uri.fsPath);
		let type = vscode.FileType.Unknown;
		if (stat.isFile()) { type = vscode.FileType.File; }
		else if (stat.isDirectory()) { type = vscode.FileType.Directory; }
		else if (stat.isSymbolicLink()) { type = vscode.FileType.SymbolicLink; }
		return {
			type,
			ctime: stat.birthtime.getTime(),
			mtime: stat.mtime.getTime(),
			size: stat.size,
		};
	} catch {
		return undefined;
	}
}

/**
 * Count the direct children of a folder through Node fs. A streamed directory
 * handle avoids materializing the whole name list for very large folders.
 * Only safe after `canUseFastFileOperations()` confirmed Node fs and
 * `workspace.fs` see the same resource.
 */
export async function fastCountEntries(
	uri: vscode.Uri,
): Promise<{ folders: number, files: number } | undefined> {
	if (!isNativeFileUri(uri)) { return undefined; }
	const fs = getNodeFs();
	if (!fs) { return undefined; }
	try {
		const handle = await fs.promises.opendir(uri.fsPath);
		let folders = 0;
		let files = 0;
		try {
			for await (const entry of handle) {
				if (entry.isDirectory()) { folders++; } else { files++; }
			}
		} finally {
			await handle.close().catch(() => undefined);
		}
		return { folders, files };
	} catch {
		return undefined;
	}
}

/**
 * Rename without overwriting. Returns false when the caller must fall back to
 * `workspace.fs.rename` (destination exists, cross-device, permissions, or a
 * virtual/same-path-mismatch environment). The destination check narrows the
 * TOCTOU window the same way VS Code's own validateMoveCopy does.
 */
export async function fastRename(source: vscode.Uri, destination: vscode.Uri): Promise<boolean> {
	if (!isNativeFileUri(source) || !isNativeFileUri(destination)) { return false; }
	const fs = getNodeFs();
	if (!fs) { return false; }
	try {
		await fs.promises.lstat(destination.fsPath);
		return false; // let workspace.fs.rename report the standard conflict
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { return false; }
	}
	try {
		await fs.promises.rename(source.fsPath, destination.fsPath);
		return true;
	} catch {
		return false; // EXDEV/EPERM/EBUSY: workspace.fs.rename handles it
	}
}

/**
 * Rename an entry to a different case of the same path (Windows file systems,
 * where name comparison ignores case). `fastRename` refuses because lstat()
 * finds the destination, and `workspace.fs.rename` may report a conflict too;
 * Node's rename changes the case in place.
 */
export async function fastCaseRename(source: vscode.Uri, destination: vscode.Uri): Promise<boolean> {
	if (!isNativeFileUri(source) || !isNativeFileUri(destination)) { return false; }
	if (source.fsPath.toLowerCase() !== destination.fsPath.toLowerCase()
		|| source.fsPath === destination.fsPath) {
		return false;
	}
	const fs = getNodeFs();
	if (!fs) { return false; }
	// A case-sensitive directory can hold two entries that differ only by
	// case; realpath() resolves both to the on-disk name, so a genuinely
	// different destination is refused instead of being overwritten.
	try {
		const [sourceReal, destinationReal] = await Promise.all([
			fs.promises.realpath(source.fsPath),
			fs.promises.realpath(destination.fsPath).catch(() => undefined),
		]);
		if (destinationReal !== undefined && destinationReal !== sourceReal) { return false; }
	} catch {
		return false;
	}
	try {
		await fs.promises.rename(source.fsPath, destination.fsPath);
		return true;
	} catch {
		return false; // let workspace.fs.rename report the failure
	}
}

/**
 * Copy a regular file without overwriting. Folders, symlinks and special files
 * keep the workspace.fs path (folder copies are already parallel inside VS Code).
 */
export async function fastCopyFile(source: vscode.Uri, destination: vscode.Uri): Promise<boolean> {
	if (!isNativeFileUri(source) || !isNativeFileUri(destination)) { return false; }
	const fs = getNodeFs();
	if (!fs) { return false; }
	let sourceStat: import('fs').Stats;
	try {
		sourceStat = await fs.promises.lstat(source.fsPath);
	} catch {
		return false;
	}
	if (!sourceStat.isFile()) { return false; }
	try {
		await fs.promises.copyFile(source.fsPath, destination.fsPath, fs.constants.COPYFILE_EXCL);
	} catch {
		return false; // destination exists or the copy failed; let workspace.fs report it
	}
	// copyFile writes the contents; keep the permission bits as well (best
	// effort, e.g. read-only files).
	try { await fs.promises.chmod(destination.fsPath, sourceStat.mode & 0o777); } catch { /* ignore */ }
	return true;
}
