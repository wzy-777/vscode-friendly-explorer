import os from 'os';
import path from 'path';
import vscode from 'vscode';
import { assert } from 'chai';

import CustomSorter from '../../gallery/sorter';
import {
	canGenerateThumbnail,
	thumbnailBucket,
	thumbnailId,
} from '../../gallery/thumbnails';
import {
	getAbsolutePath,
	getParentFolderPath,
	getRelativePath,
	isEqualOrParentUri,
	relativeFolderLabel,
} from '../../utils';
import { TImage, TImageGroup, TSubfolder } from 'custom_typings';

function image(name: string, overrides: Partial<TImage> = {}): TImage {
	return {
		id: name,
		uri: vscode.Uri.file(`/home/user/folder/${name}`),
		name,
		ext: name.split('.').pop()?.toUpperCase() ?? '',
		size: 100,
		mtime: 1000,
		ctime: 1000,
		statsLoaded: true,
		isImage: true,
		...overrides,
	};
}

function folder(name: string): TSubfolder {
	return {
		id: name,
		uri: vscode.Uri.file(`/home/user/folder/${name}`),
		name,
		mtime: 1000,
		ctime: 1000,
		statsLoaded: true,
	};
}

suite('wzy-777.friendly-explorer: Gallery Test Suite', () => {
	vscode.window.showInformationMessage('Gallery Test Suite started.');

	test('CustomSorter.constructor()', () => {
		const sorter = new CustomSorter();

		// check default values
		assert.strictEqual(sorter.valueName, 'name');
		assert.strictEqual(sorter.ascending, true);
	});

	test('CustomSorter.sort(): folders come first and follow name/date columns', () => {
		const sorter = new CustomSorter();
		const folders = [
			folder('zeta'),
			{ ...folder('alpha'), mtime: 300 },
			{ ...folder('middle'), mtime: 100 },
		];
		const images = [image('b.jpg', { size: 200 }), image('a.jpg', { size: 100 })];

		const bySize = sorter.sort({ folders, images }, 'size', false);
		assert.deepEqual(bySize.folders.map(item => item.name), ['alpha', 'middle', 'zeta']);
		assert.deepEqual(bySize.images.map(item => item.name), ['b.jpg', 'a.jpg']);

		const byNameDescending = sorter.sort({ folders, images }, 'name', false);
		assert.deepEqual(byNameDescending.folders.map(item => item.name), ['zeta', 'middle', 'alpha']);

		const byModifiedTime = sorter.sort({ folders, images }, 'mtime', false);
		assert.deepEqual(byModifiedTime.folders.map(item => item.name), ['zeta', 'alpha', 'middle']);
	});

	test('CustomSorter.sort(): sort images by name', () => {
		const sorter = new CustomSorter();
		const result = sorter.sort(
			{
				folders: [],
				images: [image('img10.jpg'), image('img2.jpg'), image('img1.jpg')],
			},
			'name',
			true,
		);

		assert.deepEqual(
			result.images.map(item => item.name),
			['img1.jpg', 'img2.jpg', 'img10.jpg'],
		);
	});

	test('CustomSorter.sort(): sort images by size asc/desc', () => {
		const sorter = new CustomSorter();
		const images = [image('small.jpg', { size: 10 }), image('large.jpg', { size: 300 }), image('medium.jpg', { size: 100 })];

		const ascending = sorter.sort({ folders: [], images }, 'size', true);
		assert.deepEqual(ascending.images.map(item => item.name), ['small.jpg', 'medium.jpg', 'large.jpg']);

		const descending = sorter.sort({ folders: [], images }, 'size', false);
		assert.deepEqual(descending.images.map(item => item.name), ['large.jpg', 'medium.jpg', 'small.jpg']);
	});

	test('CustomSorter.sort(): sort images by type, modified time and created time', () => {
		const sorter = new CustomSorter();
		const images = [
			image('a.png', { ext: 'PNG', mtime: 200, ctime: 300 }),
			image('b.jpg', { ext: 'JPG', mtime: 100, ctime: 200 }),
			image('c.gif', { ext: 'GIF', mtime: 300, ctime: 100 }),
		];

		assert.deepEqual(
			sorter.sort({ folders: [], images }, 'ext', true).images.map(item => item.name),
			['c.gif', 'b.jpg', 'a.png'],
		);
		assert.deepEqual(
			sorter.sort({ folders: [], images }, 'mtime', false).images.map(item => item.name),
			['c.gif', 'a.png', 'b.jpg'],
		);
		assert.deepEqual(
			sorter.sort({ folders: [], images }, 'ctime', true).images.map(item => item.name),
			['c.gif', 'b.jpg', 'a.png'],
		);
	});

	test('CustomSorter.sortRecursive(): groups by path and sorts images', () => {
		const sorter = new CustomSorter();
		const groups: TImageGroup[] = [
			{
				id: 'b',
				uri: vscode.Uri.file('/home/user/root/b'),
				path: '/home/user/root/b',
				name: 'b',
				mtime: 1000,
				ctime: 1000,
				statsLoaded: true,
				images: [image('b2.jpg', { size: 20 }), image('b1.jpg', { size: 10 })],
			},
			{
				id: 'a',
				uri: vscode.Uri.file('/home/user/root/a'),
				path: '/home/user/root/a',
				name: 'a',
				mtime: 1000,
				ctime: 1000,
				statsLoaded: true,
				images: [image('a2.jpg', { size: 30 }), image('a1.jpg', { size: 40 })],
			},
		];

		const ascending = sorter.sortRecursive(groups, 'size', true);
		assert.deepEqual(ascending.map(group => group.name), ['a', 'b']);
		assert.deepEqual(ascending[0].images.map(item => item.name), ['a2.jpg', 'a1.jpg']);
		assert.deepEqual(ascending[1].images.map(item => item.name), ['b1.jpg', 'b2.jpg']);

		const descending = sorter.sortRecursive(groups, 'size', false);
		assert.deepEqual(descending[0].images.map(item => item.name), ['a1.jpg', 'a2.jpg']);
	});

	test('CustomSorter.sort(): ties are broken by name ascending', () => {
		const sorter = new CustomSorter();
		const images = [image('b.jpg', { size: 100 }), image('a.jpg', { size: 100 }), image('c.jpg', { size: 90 })];

		const result = sorter.sort({ folders: [], images }, 'size', false);
		assert.deepEqual(result.images.map(item => item.name), ['a.jpg', 'b.jpg', 'c.jpg']);
	});

	test('CustomSorter.sort(): entries with unknown metadata sort last', () => {
		const sorter = new CustomSorter();
		const images = [
			image('unknown.jpg', { size: 999, statsLoaded: false }),
			image('small.jpg', { size: 10 }),
			image('large.jpg', { size: 300 }),
		];

		assert.deepEqual(
			sorter.sort({ folders: [], images }, 'size', true).images.map(item => item.name),
			['small.jpg', 'large.jpg', 'unknown.jpg'],
		);
		assert.deepEqual(
			sorter.sort({ folders: [], images }, 'size', false).images.map(item => item.name),
			['large.jpg', 'small.jpg', 'unknown.jpg'],
		);
	});

	test('relativeFolderLabel(): Windows drive-letter case does not leak into labels', () => {
		assert.strictEqual(
			relativeFolderLabel('/D:/datasets/demo', '/d:/datasets/demo', true),
			'',
		);
		assert.strictEqual(
			relativeFolderLabel('/D:/datasets/demo', '/d:/datasets/demo/train', true),
			'train',
		);
		assert.strictEqual(
			relativeFolderLabel('/D:/datasets/demo/', '/d:/datasets/demo/train/', true),
			'train',
		);
	});

	test('relativeFolderLabel(): case-sensitive roots and sibling prefixes', () => {
		assert.strictEqual(
			relativeFolderLabel('/home/user/demo', '/home/user/demo/train', false),
			'train',
		);
		assert.strictEqual(
			relativeFolderLabel('/home/user/demo', '/home/user/demo2/train', false),
			'../demo2/train',
		);
	});

	test('relativeFolderLabel(): lowercasing that changes length must not truncate', () => {
		// "İ".toLowerCase() is two code units; slicing by the lowercased prefix
		// length used to drop the leading character of the relative path.
		assert.strictEqual(
			relativeFolderLabel('/C:/Users/İbrahim/Photos', '/C:/Users/İbrahim/Photos/photo.png', true),
			'photo.png',
		);
	});

	test('getAbsolutePath(): native file-system path with decoded characters', () => {
		const folder = vscode.Uri.file(path.join(os.tmpdir(), 'fexp root'));
		const file = vscode.Uri.joinPath(folder, 'a b.png');

		assert.strictEqual(getAbsolutePath(file), file.fsPath);
		assert.isTrue(getAbsolutePath(file).endsWith(path.join('fexp root', 'a b.png')));
	});

	test('getAbsolutePath(): a bare drive letter is made the drive root', () => {
		if (process.platform !== 'win32') { return; }
		// Uri.fsPath for file:///c: is "c:", which is drive-relative in cmd.exe.
		assert.strictEqual(getAbsolutePath(vscode.Uri.parse('file:///c:')), 'c:\\');
	});

	test('getRelativePath(): relative to the gallery root', () => {
		const root = vscode.Uri.file(path.join(os.tmpdir(), 'fexp-root'));
		const child = vscode.Uri.joinPath(root, 'sub', 'a b.png');

		assert.strictEqual(getRelativePath(root, child), path.join('sub', 'a b.png'));
		// The root itself has no shorter relative form.
		assert.strictEqual(getRelativePath(root, root), '.');
	});

	test('getRelativePath(): items outside the root fall back to an absolute path', () => {
		const root = vscode.Uri.file(path.join(os.tmpdir(), 'fexp-root'));
		const other = vscode.Uri.file(path.join(os.tmpdir(), 'fexp-other', 'a.png'));

		assert.strictEqual(getRelativePath(root, other), getAbsolutePath(other));
	});

	test('getRelativePath(): POSIX filenames may contain literal backslashes', () => {
		if (process.platform === 'win32') { return; }
		const root = vscode.Uri.file(path.join(os.tmpdir(), 'fexp-root'));
		const child = vscode.Uri.joinPath(root, 'a\\b.png');

		assert.strictEqual(getRelativePath(root, child), 'a\\b.png');
	});

	test('getRelativePath(): POSIX root ending in a literal backslash', () => {
		if (process.platform === 'win32') { return; }
		const root = vscode.Uri.file(path.join(os.tmpdir(), 'fexp-root\\'));
		const child = root.with({ path: `${root.path}/a.png` });

		assert.strictEqual(getRelativePath(root, child), 'a.png');
		assert.strictEqual(getRelativePath(root, root), '.');
	});

	test('getParentFolderPath(): drive roots keep their trailing slash', () => {
		assert.strictEqual(getParentFolderPath('/d:/a.png'), '/d:/');
		assert.strictEqual(getParentFolderPath('/d:/sub/a.png'), '/d:/sub');
		assert.strictEqual(getParentFolderPath('/home/me/a.png'), '/home/me');
		assert.strictEqual(getParentFolderPath('/a.png'), '/');
	});

	test('isEqualOrParentUri(): a backslash is not a path separator', () => {
		const root = vscode.Uri.parse('memfs:/data/photos\\');
		const child = vscode.Uri.parse('memfs:/data/photos\\/a.png');

		assert.isTrue(isEqualOrParentUri(child, root));
		assert.isFalse(isEqualOrParentUri(vscode.Uri.parse('memfs:/data/other/a.png'), root));
	});
});

suite('Thumbnails', () => {
	test('canGenerateThumbnail(): supported formats only', () => {
		for (const ext of ['JPG', 'JPEG', 'PNG', 'WEBP', 'AVIF', 'jfif']) {
			assert.isTrue(canGenerateThumbnail({ isImage: true, ext }), ext);
		}
		// SVG is served as-is (rasterization is opt-out), animation must keep
		// playing, and the shipped libvips build cannot decode BMP/ICO.
		for (const ext of ['SVG', 'GIF', 'BMP', 'ICO', 'TIFF']) {
			assert.isFalse(canGenerateThumbnail({ isImage: true, ext }), ext);
		}
		assert.isFalse(canGenerateThumbnail({ isImage: false, ext: 'PNG' }));
	});

	test('thumbnailBucket(): only list has its own bucket', () => {
		assert.strictEqual(thumbnailBucket('list'), 'list');
		assert.strictEqual(thumbnailBucket('grid'), 'grid');
		assert.strictEqual(thumbnailBucket('recursive'), 'grid');
	});

	test('thumbnailId(): stable per URI and case-folded on Windows', () => {
		const upper = vscode.Uri.file('C:\\Photos\\A.png');
		const lower = vscode.Uri.file('c:\\photos\\a.png');
		assert.strictEqual(thumbnailId(upper), thumbnailId(upper));
		if (process.platform === 'win32') {
			assert.strictEqual(thumbnailId(upper), thumbnailId(lower));
		}
		const other = vscode.Uri.file('C:\\Photos\\B.png');
		assert.notStrictEqual(thumbnailId(upper), thumbnailId(other));
	});
});
