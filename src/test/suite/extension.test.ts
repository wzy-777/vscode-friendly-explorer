import vscode from 'vscode';
import { assert } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as utils from '../../utils';
import { canUseFastFileOperations, fastCopyFile, fastRealpath, fastRename, fastStat } from '../../node_fs';

suite('wzy-777.friendly-explorer: Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');

	test('utils.nonce', () => {
		const nonce0 = utils.nonce;
		const nonce1 = utils.nonce;

		assert.strictEqual(nonce0[0], 'N');
		assert.strictEqual(nonce1[0], 'N');
		assert.isAtLeast(nonce0.length, 1 + 12);
		assert.isAtLeast(nonce1.length, 1 + 12);
		assert.strictEqual(nonce0, nonce1, 'utils.nonce should be time-independent');
	});

	test('utils.getCwd()', () => {
		const cwdSegments = utils.getCwd().split('/');
		assert.strictEqual(cwdSegments.slice(-3).join('/'), 'src/test/samples');
	});

	test('utils.getParentUri()', () => {
		assert.strictEqual(
			utils.getParentUri(vscode.Uri.parse('file:///home/user/folder'))?.path,
			'/home/user',
		);
		assert.strictEqual(
			utils.getParentUri(vscode.Uri.parse('file:///c:/Users/user'))?.path,
			'/c:/Users',
		);
		assert.strictEqual(
			utils.getParentUri(vscode.Uri.parse('file://server/share/folder'))?.path,
			'/share',
		);
		assert.isUndefined(utils.getParentUri(vscode.Uri.parse('file:///')));
		assert.isUndefined(utils.getParentUri(vscode.Uri.parse('file:///c:/')));
		assert.isUndefined(utils.getParentUri(vscode.Uri.parse('file://server/share')));
	});

	test('utils.getUriName() does not double-decode percent escapes', () => {
		assert.strictEqual(
			utils.getUriName(vscode.Uri.parse('file:///c:/work/100%2525')),
			'100%25',
		);
	});

	test('utils.escapeHtml()', () => {
		assert.strictEqual(
			utils.escapeHtml(`<img src="x" onerror='alert(1)'>`),
			'&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt;',
		);
	});

	test('utils.getDisplayPath()', () => {
		assert.strictEqual(
			utils.getDisplayPath(vscode.Uri.parse('file:///c:/Users/user/photos')),
			'C:\\Users\\user\\photos',
		);
		assert.strictEqual(utils.getDisplayPath(vscode.Uri.parse('file:///c:/')), 'C:\\');
		assert.strictEqual(
			utils.getDisplayPath(vscode.Uri.parse('file:///home/user/photos')),
			'/home/user/photos',
		);
		assert.strictEqual(
			utils.getDisplayPath(vscode.Uri.parse('file://server/share/folder')),
			'\\\\server\\share\\folder',
		);
	});

	test('utils.getResourceAnchor()', () => {
		assert.strictEqual(
			utils.getResourceAnchor(vscode.Uri.parse('file:///c:/Users/user/photos')).path,
			'/c:/',
		);
		assert.strictEqual(
			utils.getResourceAnchor(vscode.Uri.parse('file:///home/user/photos')).path,
			process.platform === 'win32' ? '/home/user/photos' : '/',
		);
		assert.strictEqual(
			utils.getResourceAnchor(vscode.Uri.parse('file://server/share/folder')).toString(),
			'file://server/share',
		);
		// Non-file schemes stay exact: a scheme-root anchor is not portable
		// across VS Code versions that check localResourceRoots by fsPath.
		assert.strictEqual(
			utils.getResourceAnchor(vscode.Uri.parse('vscode-vfs://github/owner/repo')).path,
			'/owner/repo',
		);
	});

	test('utils.isEqualOrParentUri()', () => {
		const root = vscode.Uri.parse('file:///home/user');
		assert.isTrue(utils.isEqualOrParentUri(root, root));
		assert.isTrue(utils.isEqualOrParentUri(vscode.Uri.parse('file:///home/user/photos'), root));
		assert.isFalse(utils.isEqualOrParentUri(vscode.Uri.parse('file:///home/user2'), root));
		assert.isFalse(utils.isEqualOrParentUri(
			vscode.Uri.parse('file:///home/user'),
			vscode.Uri.parse('file:///home/user/photos'),
		));

		if (process.platform === 'win32') {
			const driveRoot = vscode.Uri.parse('file:///c:/');
			assert.isTrue(utils.isEqualOrParentUri(vscode.Uri.parse('file:///c:/Users'), driveRoot));
			assert.isTrue(utils.isEqualOrParentUri(vscode.Uri.parse('file:///C:/Users'), driveRoot));
			// `file:///` is the current drive root on Windows, not a parent of
			// drive-lettered paths.
			assert.isFalse(utils.isEqualOrParentUri(
				vscode.Uri.parse('file:///c:/Users'),
				vscode.Uri.parse('file:///'),
			));
			assert.isTrue(utils.isEqualOrParentUri(
				vscode.Uri.parse('file://SERVER/Share/x'),
				vscode.Uri.parse('file://server/share'),
			));
		}
	});

	test('utils.isSameFolderUri()', () => {
		const root = vscode.Uri.parse('file:///home/user/photos');
		assert.isTrue(utils.isSameFolderUri(root, root));
		assert.isFalse(utils.isSameFolderUri(vscode.Uri.parse('file:///home/user/photos2'), root));
		assert.isFalse(utils.isSameFolderUri(vscode.Uri.parse('file:///home/user/photos/sub'), root));

		if (process.platform === 'win32') {
			assert.isTrue(utils.isSameFolderUri(
				vscode.Uri.parse('file:///C:/Photos/'),
				vscode.Uri.parse('file:///c:/photos'),
			));
		}
	});

	test('utils.resolveFolderPath()', () => {
		const root = vscode.Uri.parse('file:///home/user/work');
		assert.strictEqual(utils.resolveFolderPath(root, ' /home/user/photos ')?.path, '/home/user/photos');
		assert.strictEqual(utils.resolveFolderPath(root, 'photos')?.path, '/home/user/work/photos');
		assert.strictEqual(utils.resolveFolderPath(root, '../photos')?.path, '/home/user/photos');
		assert.strictEqual(
			utils.resolveFolderPath(root, '"/home/user/photos"')?.path,
			'/home/user/photos',
		);
		assert.strictEqual(
			utils.resolveFolderPath(root, 'file:///srv/images')?.toString(),
			'file:///srv/images',
		);
		assert.isUndefined(utils.resolveFolderPath(root, '   '));

		if (process.platform === 'win32') {
			const unc = utils.resolveFolderPath(root, '//fileserver/media');
			assert.strictEqual(unc?.authority, 'fileserver');
			assert.strictEqual(unc?.path.replace(/\/$/, ''), '/media');

			const driveRoot = vscode.Uri.parse('file:///c:/');
			assert.strictEqual(utils.resolveFolderPath(driveRoot, '..')?.path, '/c:/');
			assert.strictEqual(utils.resolveFolderPath(driveRoot, '/Windows')?.path, '/c:/Windows');
			assert.isUndefined(utils.resolveFolderPath(driveRoot, '\\\\fileserver'));
			assert.isUndefined(utils.resolveFolderPath(driveRoot, '//fileserver'));
		}
	});

	test('utils.validateFolderName()', () => {
		assert.isUndefined(utils.validateFolderName('New Folder'));
		assert.isUndefined(utils.validateFolderName('图片素材'));
		assert.isString(utils.validateFolderName('   '));
		assert.isString(utils.validateFolderName('a/b'));
		assert.isString(utils.validateFolderName('..'));
		// Non-Windows file systems accept these even on a Windows host.
		assert.isUndefined(utils.validateFolderName('notes: 2024', false));
		assert.isUndefined(utils.validateFolderName('a*b', false));
		if (process.platform === 'win32') {
			assert.isString(utils.validateFolderName('a*b'));
			assert.isString(utils.validateFolderName('trailing.'));
		}
	});

	test('utils name snapshot helpers stay on the safe side', () => {
		const fileUri = vscode.Uri.file(process.platform === 'win32' ? 'C:\\tmp' : '/tmp');
		assert.strictEqual(
			utils.canSnapshotFolderNames(fileUri),
			process.platform === 'win32' || process.platform === 'linux',
		);
		assert.isFalse(utils.canSnapshotFolderNames(vscode.Uri.parse('untitled:/tmp')));
		assert.strictEqual(
			utils.fileNameKey(fileUri, 'README.md'),
			process.platform === 'win32' || process.platform === 'darwin'
				? 'readme.md' : 'README.md',
		);
	});

	test('utils.mapConcurrent() preserves order and bounds concurrency', async () => {
		let active = 0;
		let peak = 0;
		const results = await utils.mapConcurrent([1, 2, 3, 4, 5, 6], 2, async (value) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise(resolve => setTimeout(resolve, 5));
			active--;
			return value * 2;
		});
		assert.deepEqual(results, [2, 4, 6, 8, 10, 12]);
		assert.isAtMost(peak, 2);
	});

	test('node_fs fast copy/rename stays local and never overwrites', async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fexp-fast-'));
		try {
			const source = vscode.Uri.file(path.join(dir, 'source.txt'));
			const copy = vscode.Uri.file(path.join(dir, 'copy.txt'));
			const moved = vscode.Uri.file(path.join(dir, 'moved.txt'));
			await fs.promises.writeFile(source.fsPath, 'hello');

			assert.isTrue(await canUseFastFileOperations(vscode.Uri.file(dir)));
			assert.isTrue(await fastCopyFile(source, copy));
			assert.strictEqual(await fs.promises.readFile(copy.fsPath, 'utf8'), 'hello');
			assert.isTrue(await fastRename(source, moved));
			assert.isFalse(await fastRename(moved, copy), 'destination exists');
			assert.strictEqual(await fs.promises.readFile(moved.fsPath, 'utf8'), 'hello');
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});

	test('node_fs fastRealpath resolves symlinks and junctions', async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fexp-real-'));
		try {
			const realDir = path.join(dir, 'real');
			const nested = path.join(realDir, 'nested');
			const link = path.join(dir, 'link');
			await fs.promises.mkdir(nested, { recursive: true });
			await fs.promises.symlink(
				realDir,
				link,
				process.platform === 'win32' ? 'junction' : 'dir',
			);
			const resolved = await fastRealpath(vscode.Uri.file(path.join(link, 'nested')));
			assert.isDefined(resolved);
			const expected = await fs.promises.realpath(nested);
			assert.strictEqual(
				resolved!.fsPath.toLowerCase(),
				vscode.Uri.file(expected).fsPath.toLowerCase(),
			);
			assert.isUndefined(await fastRealpath(vscode.Uri.parse('untitled:/tmp')));
			assert.isUndefined(await fastRealpath(vscode.Uri.file(path.join(dir, 'missing'))));
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});

	test('node_fs fastStat matches workspace.fs.stat fields', async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fexp-stat-'));
		try {
			const file = vscode.Uri.file(path.join(dir, 'stat.txt'));
			const folder = vscode.Uri.file(path.join(dir, 'sub'));
			await fs.promises.writeFile(file.fsPath, 'hello stat');
			await fs.promises.mkdir(folder.fsPath);
			// Touch after a short delay: Node's ctime (inode change time) then
			// differs from birthtime, which VS Code reports as FileStat.ctime.
			await new Promise(resolve => setTimeout(resolve, 50));
			const touched = new Date(Date.now() - 60_000);
			await fs.promises.utimes(file.fsPath, touched, touched);

			const expectedFile = await vscode.workspace.fs.stat(file);
			const actualFile = await fastStat(file);
			assert.isDefined(actualFile);
			const fileStat = actualFile!;
			assert.strictEqual(fileStat.type & vscode.FileType.File, vscode.FileType.File);
			assert.strictEqual(fileStat.size, expectedFile.size);
			assert.strictEqual(fileStat.mtime, expectedFile.mtime);
			assert.strictEqual(fileStat.ctime, expectedFile.ctime);

			const expectedFolder = await vscode.workspace.fs.stat(folder);
			const actualFolder = await fastStat(folder);
			assert.isDefined(actualFolder);
			const folderStat = actualFolder!;
			assert.strictEqual(folderStat.type & vscode.FileType.Directory, vscode.FileType.Directory);
			assert.strictEqual(folderStat.mtime, expectedFolder.mtime);
			assert.strictEqual(folderStat.ctime, expectedFolder.ctime);

			assert.isUndefined(await fastStat(vscode.Uri.file(path.join(dir, 'missing.txt'))));
		} finally {
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});
});