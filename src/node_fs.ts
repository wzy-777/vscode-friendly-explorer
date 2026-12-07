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
