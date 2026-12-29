import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import vscode from 'vscode';
import { assert } from 'chai';

import CustomSorter from '../../gallery/sorter';
import {
	clipboardConsumedByPaste,
	clipboardMatches,
	clipboardStateMessage,
	GalleryClipboard,
	TClipboardEntry,
	TClipboardState,
} from '../../gallery/clipboard';
import {
	canGenerateThumbnail,
	clampThumbnailConcurrency,
	DEFAULT_GRID_THUMBNAIL_PX,
	DEFAULT_LIST_THUMBNAIL_PX,
	DEFAULT_THUMBNAIL_CONCURRENCY,
	GRID_THUMBNAIL_SIZES,
	LIST_THUMBNAIL_SIZES,
	resolveThumbnailSize,
	thumbnailBucket,
	thumbnailId,
	ThumbnailStore,
} from '../../gallery/thumbnails';
import {
	getAbsolutePath,
	getParentFolderPath,
	getRelativePath,
	isEqualOrParentUri,
	itemId,
	itemUriKey,
	fileNameKey,
	readPackageJSON,
	readRecursiveGroups,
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

function clipboardEntry(
	name: string,
	kind: TClipboardEntry["kind"] = "file",
): TClipboardEntry {
	return {
		id: `id-${name}`,
		kind,
		name,
		uri: vscode.Uri.file(`/home/user/folder/${name}`),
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

	test('clipboardStateMessage(): cut ids are dimmed, copies are not', () => {
		assert.deepEqual(clipboardStateMessage(undefined), {
			command: "POST.gallery.clipboardState",
			count: 0,
			isCut: false,
			ids: [],
		});
		const items = [clipboardEntry('a.png', 'image'), clipboardEntry('sub', 'folder')];
		assert.deepEqual(clipboardStateMessage({ items, isCut: false }), {
			command: "POST.gallery.clipboardState",
			count: 2,
			isCut: false,
			ids: [],
		});
		assert.deepEqual(clipboardStateMessage({ items, isCut: true }), {
			command: "POST.gallery.clipboardState",
			count: 2,
			isCut: true,
			ids: ['id-a.png', 'id-sub'],
		});
	});

	test('clipboardMatches(): same entries and mode survive reorder/new objects only', () => {
		const a = clipboardEntry('a.txt');
		const b = clipboardEntry('b.txt');
		const snapshot: TClipboardState = { items: [a, b], isCut: true };
		assert.isTrue(clipboardMatches({ items: [{ ...b }, { ...a }], isCut: true }, snapshot));
		assert.isFalse(clipboardMatches({ items: [b, a], isCut: false }, snapshot));
		assert.isFalse(clipboardMatches({ items: [a], isCut: true }, snapshot));
		assert.isFalse(clipboardMatches(undefined, snapshot));
		const moved = { ...a, uri: vscode.Uri.file('/home/user/elsewhere/a.txt') };
		assert.isFalse(clipboardMatches({ items: [moved, b], isCut: true }, snapshot));
	});

	test('clipboardConsumedByPaste(): only a paste that shrank the snapshot counts', () => {
		const a = clipboardEntry('a.txt');
		const b = clipboardEntry('b.txt');
		const c = clipboardEntry('c.txt');
		const snapshot: TClipboardState = { items: [a, b], isCut: true };
		const remaining: TClipboardState = { items: [b], isCut: true };
		const consumed = [{ snapshot, remaining }];

		// Cleared by a paste: no clipboard left to retry.
		assert.isTrue(clipboardConsumedByPaste(undefined, snapshot));
		assert.isFalse(clipboardConsumedByPaste({ items: [a, b], isCut: true }, snapshot));
		assert.isFalse(clipboardConsumedByPaste({ items: [a], isCut: true }, snapshot));
		assert.isFalse(clipboardConsumedByPaste({ items: [b], isCut: true }, snapshot),
			'a prune or a new subset Cut is not a paste consumption');
		assert.isTrue(clipboardConsumedByPaste({ items: [b], isCut: true }, snapshot, consumed));
		assert.isFalse(clipboardConsumedByPaste({ items: [a], isCut: true }, snapshot, consumed));
		assert.isFalse(clipboardConsumedByPaste({ items: [c], isCut: true }, snapshot, consumed));
		assert.isFalse(clipboardConsumedByPaste({ items: [a, b], isCut: false }, snapshot, consumed));

		const fullyConsumed = [{ snapshot, remaining: undefined }];
		assert.isTrue(clipboardConsumedByPaste(undefined, snapshot, fullyConsumed));
		assert.isFalse(clipboardConsumedByPaste({ items: [c], isCut: true }, snapshot, fullyConsumed),
			'an unrelated replacement clipboard is not consumed');

		// A retry chain (S -> [b,c] -> [b]) still marks the original snapshot
		// consumed when a waiting paste resumes against the final state.
		const abc: TClipboardState = { items: [a, b, c], isCut: true };
		const bc: TClipboardState = { items: [b, c], isCut: true };
		const chain = [
			{ snapshot: abc, remaining: bc },
			{ snapshot: bc, remaining },
		];
		assert.isTrue(clipboardConsumedByPaste(remaining, abc, chain));
		assert.isFalse(clipboardConsumedByPaste({ items: [c], isCut: true }, abc, chain));

		// A snapshot trimmed by a missing-item preflight is also covered when
		// the paste records both the original and trimmed snapshots.
		const original: TClipboardState = { items: [a, b, c], isCut: true };
		const trimmed: TClipboardState = { items: [a, b], isCut: true };
		const lineage = [
			{ snapshot: trimmed, remaining },
			{ snapshot: original, remaining },
		];
		assert.isTrue(clipboardConsumedByPaste(remaining, original, lineage));

		const copy: TClipboardState = { items: [a, b], isCut: false };
		assert.isFalse(clipboardConsumedByPaste(undefined, copy));
		assert.isFalse(clipboardConsumedByPaste({ items: [a], isCut: true }, copy));
	});

	test('GalleryClipboard: the paste guard allows one panel at a time', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(a, () => undefined);
		clipboard.attach(b, () => undefined);

		assert.isFalse(clipboard.isPasting());
		assert.isTrue(clipboard.tryBeginPaste(a));
		assert.isTrue(clipboard.isPasting());
		assert.isFalse(clipboard.tryBeginPaste(b));
		clipboard.endPaste(b);
		assert.isFalse(clipboard.tryBeginPaste(b), 'a non-owner cannot release the guard');
		clipboard.endPaste(a);
		assert.isFalse(clipboard.isPasting());
		assert.isTrue(clipboard.tryBeginPaste(b));
		clipboard.endPaste(b);
	});

	test('GalleryClipboard: paste state, sources/target and detached owners are tracked', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(a, () => undefined);
		clipboard.attach(b, () => undefined);
		const busy: boolean[] = [];
		const stop = clipboard.addPasteStateListener(state => busy.push(state));

		const entries = [clipboardEntry('a.txt'), clipboardEntry('sub', 'folder')];
		const target = vscode.Uri.file('/home/user/target');
		assert.isTrue(clipboard.tryBeginPaste(a, entries));
		clipboard.setPasteTarget(a, target);
		assert.deepEqual(clipboard.pastingUris(), [
			...entries.map(entry => entry.uri),
			target,
		]);
		assert.deepEqual(busy, [true]);

		// Closing the tab that started the paste keeps the guard (the file
		// operations are still running) but marks it as detached.
		clipboard.detach(a);
		assert.isTrue(clipboard.isPasting());
		assert.isTrue(clipboard.isPastingFromDetached());
		assert.isFalse(clipboard.tryBeginPaste(b));
		assert.deepEqual(clipboard.pastingUris(), [
			...entries.map(entry => entry.uri),
			target,
		]);

		clipboard.endPaste(a);
		assert.isFalse(clipboard.isPasting());
		assert.isFalse(clipboard.isPastingFromDetached());
		assert.deepEqual(clipboard.pastingUris(), []);
		assert.deepEqual(busy, [true, false]);

		stop();
		assert.isTrue(clipboard.tryBeginPaste(b, entries));
		clipboard.endPaste(b);
		assert.deepEqual(busy, [true, false], 'unsubscribed listeners are not called');
	});

	test('GalleryClipboard: consumption records are cleared by a new Cut/Copy or setting change', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(a, () => undefined);
		clipboard.attach(b, () => undefined);

		const snapshot: TClipboardState = {
			items: [clipboardEntry('a.txt'), clipboardEntry('b.txt')],
			isCut: true,
		};
		const remaining: TClipboardState = { items: [clipboardEntry('b.txt')], isCut: true };
		clipboard.markPasteConsumed(snapshot, remaining);
		assert.strictEqual(clipboard.consumedPastes().length, 1);
		clipboard.markPasteConsumed(snapshot, remaining);
		assert.strictEqual(clipboard.consumedPastes().length, 1, 'identical records are deduped');
		clipboard.markPasteConsumed(snapshot, {
			items: snapshot.items.map(item => ({ ...item })),
			isCut: true,
		});
		assert.strictEqual(clipboard.consumedPastes().length, 1,
			'a paste that did not shrink the clipboard records nothing');
		clipboard.clearConsumed();
		assert.strictEqual(clipboard.consumedPastes().length, 0);

		clipboard.markPasteConsumed(snapshot, remaining);
		clipboard.setShared(false);
		assert.strictEqual(clipboard.consumedPastes().length, 0,
			'switching sharing mode drops stale consumption records');

		clipboard.markPasteConsumed(snapshot, undefined);
		clipboard.detach(a);
		clipboard.detach(b);
		assert.strictEqual(clipboard.consumedPastes().length, 0,
			'the last panel closing drops consumption records');
	});

	test('GalleryClipboard: pruning keeps consumption lineage pointing at the shrunken state', () => {
		const a = clipboardEntry('a.txt');
		const b = clipboardEntry('b.txt');
		const snapshot: TClipboardState = { items: [a, b], isCut: true };
		const remaining: TClipboardState = { items: [b], isCut: true };
		const clipboard = new GalleryClipboard<{ name: string }>(true);
		clipboard.markPasteConsumed(snapshot, remaining);
		clipboard.noteClipboardShrunk(remaining, undefined);
		assert.isUndefined(clipboard.consumedPastes()[0].remaining,
			'pruning the failed subset to nothing ends the lineage');
		assert.isTrue(clipboardConsumedByPaste(undefined, snapshot, clipboard.consumedPastes()));

		clipboard.clearConsumed();
		const bc: TClipboardState = { items: [b, clipboardEntry('c.txt')], isCut: true };
		clipboard.markPasteConsumed(snapshot, bc);
		clipboard.noteClipboardShrunk(bc, remaining);
		assert.strictEqual(clipboard.consumedPastes()[0].remaining, remaining);
		assert.isTrue(clipboardConsumedByPaste(remaining, snapshot, clipboard.consumedPastes()));
	});

	test('GalleryClipboard: active mutations are tracked across panels and reset', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(a, () => undefined);
		clipboard.attach(b, () => undefined);
		const one = vscode.Uri.file('/home/user/one');
		const two = vscode.Uri.file('/home/user/two');
		assert.deepEqual(clipboard.mutationUris(), []);
		clipboard.beginMutation(a, [one]);
		clipboard.beginMutation(b, [two, one]);
		assert.deepEqual(clipboard.mutationUris(), [one, two, one]);
		clipboard.endMutation(a);
		assert.deepEqual(clipboard.mutationUris(), [two, one]);
		clipboard.endMutation(b);
		assert.deepEqual(clipboard.mutationUris(), []);

		// A mutation cannot register over an active paste's sources/target.
		clipboard.tryBeginPaste(a, [clipboardEntry('one', 'folder')]);
		clipboard.setPasteTarget(a, one);
		assert.isFalse(clipboard.beginMutation(b, [one]), 'overlaps the paste target');
		assert.isFalse(clipboard.beginMutation(b, [vscode.Uri.file('/home/user/one/child')]),
			'child of the paste target');
		assert.isTrue(clipboard.beginMutation(b, [two]));
		clipboard.endMutation(b);
		clipboard.endPaste(a);
		assert.isTrue(clipboard.beginMutation(a, [one]));

		clipboard.reset();
		assert.deepEqual(clipboard.mutationUris(), []);
	});

	test('fileNameKey() and itemUriKey(): platform name folding is testable anywhere', () => {
		const folder = vscode.Uri.parse('file:///tmp/target');
		// Windows folds Unicode case (Ü/ü, not just ASCII).
		assert.strictEqual(fileNameKey(folder, 'Übersicht.txt', 'win32'), 'übersicht.txt');
		assert.strictEqual(fileNameKey(folder, 'Report.TXT', 'win32'), 'report.txt');
		// macOS folds case and Unicode normalization (NFC).
		assert.strictEqual(fileNameKey(folder, 'Übersicht.txt', 'darwin'), 'übersicht.txt');
		assert.strictEqual(fileNameKey(folder, 'e\u0301.txt', 'darwin'), 'é.txt');
		// Linux stays byte-exact.
		assert.strictEqual(fileNameKey(folder, 'Report.TXT', 'linux'), 'Report.TXT');
		// Virtual file systems never fold.
		assert.strictEqual(fileNameKey(vscode.Uri.parse('memfs:/tmp'), 'Report.TXT', 'win32'), 'Report.TXT');

		const upper = vscode.Uri.parse('file:///C:/tmp/target/%C3%9Cbersicht.txt');
		const lower = vscode.Uri.parse('file:///c:/tmp/target/%C3%BCbersicht.txt');
		assert.strictEqual(itemUriKey(upper, 'win32'), itemUriKey(lower, 'win32'));
		assert.strictEqual(itemId(upper, 'win32'), itemId(lower, 'win32'));
		assert.notStrictEqual(itemUriKey(upper, 'linux'), itemUriKey(lower, 'linux'));
	});

	test('itemId() and clipboardMatches(): Windows path casing shares one identity', () => {
		const upper = vscode.Uri.parse('file:///D:/Proj/Photos/A.JPG');
		const lower = vscode.Uri.parse('file:///d:/proj/photos/a.jpg');
		const sameOnWindows = process.platform === 'win32';
		assert.strictEqual(itemId(upper) === itemId(lower), sameOnWindows);
		assert.strictEqual(itemUriKey(upper) === itemUriKey(lower), sameOnWindows);

		const upperEntry: TClipboardEntry = {
			id: itemId(upper),
			kind: 'image',
			name: 'A.JPG',
			uri: upper,
		};
		const lowerEntry: TClipboardEntry = {
			id: itemId(lower),
			kind: 'image',
			name: 'a.jpg',
			uri: lower,
		};
		assert.strictEqual(
			clipboardMatches({ items: [lowerEntry], isCut: true }, { items: [upperEntry], isCut: true }),
			sameOnWindows,
		);
	});

	test('GalleryClipboard: shared mode broadcasts and drops with the last panel', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const seenA: Array<TClipboardState | undefined> = [];
		const seenB: Array<TClipboardState | undefined> = [];
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(a, state => seenA.push(state));
		clipboard.attach(b, state => seenB.push(state));

		const copy: TClipboardState = { items: [clipboardEntry('a.txt')], isCut: false };
		clipboard.set(a, copy);
		assert.strictEqual(clipboard.get(a), copy);
		assert.strictEqual(clipboard.get(b), copy);
		assert.deepEqual(seenA, [copy]);
		assert.deepEqual(seenB, [copy]);

		clipboard.detach(a);
		const cut: TClipboardState = { items: [clipboardEntry('b.txt')], isCut: true };
		clipboard.set(b, cut);
		assert.deepEqual(seenA, [copy], 'detached panels are not notified');
		assert.deepEqual(seenB, [copy, cut]);
		assert.strictEqual(clipboard.get(b), cut);

		clipboard.detach(b);
		assert.isUndefined(clipboard.get(b), 'the shared clipboard drops with the last panel');
	});

	test('GalleryClipboard: per-panel mode keeps clipboards separate', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const seenA: Array<TClipboardState | undefined> = [];
		const seenB: Array<TClipboardState | undefined> = [];
		const clipboard = new GalleryClipboard<Panel>(false);
		clipboard.attach(a, state => seenA.push(state));
		clipboard.attach(b, state => seenB.push(state));

		const state: TClipboardState = { items: [clipboardEntry('a.txt')], isCut: true };
		clipboard.set(a, state);
		assert.strictEqual(clipboard.get(a), state);
		assert.isUndefined(clipboard.get(b));
		assert.deepEqual(seenA, [state]);
		assert.deepEqual(seenB, []);
	});

	test('GalleryClipboard: changing the sharing setting clears both stores', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const seenA: Array<TClipboardState | undefined> = [];
		const seenB: Array<TClipboardState | undefined> = [];
		const clipboard = new GalleryClipboard<Panel>(false);
		clipboard.attach(a, state => seenA.push(state));
		clipboard.attach(b, state => seenB.push(state));

		const local: TClipboardState = { items: [clipboardEntry('a.txt')], isCut: true };
		clipboard.set(a, local);
		clipboard.setShared(true);
		assert.deepEqual(seenA, [local, undefined]);
		assert.deepEqual(seenB, [undefined]);
		assert.isUndefined(clipboard.get(a));
		assert.isUndefined(clipboard.get(b));

		const copy: TClipboardState = { items: [clipboardEntry('b.txt')], isCut: false };
		clipboard.set(a, copy);
		assert.strictEqual(clipboard.get(b), copy, 'shared clipboard is visible in every panel');

		// Setting the same value back is a no-op and keeps the clipboard.
		clipboard.setShared(true);
		assert.strictEqual(clipboard.get(b), copy);

		clipboard.setShared(false);
		assert.isUndefined(clipboard.get(a));
		assert.isUndefined(clipboard.get(b));
		assert.deepEqual(seenA, [local, undefined, copy, undefined]);
		assert.deepEqual(seenB, [undefined, copy, undefined]);
	});

	test('GalleryClipboard: a paste finishing after its panel closed updates only remaining panels', () => {
		type Panel = { name: string };
		const a: Panel = { name: 'a' };
		const b: Panel = { name: 'b' };
		const seen: Array<TClipboardState | undefined> = [];
		const clipboard = new GalleryClipboard<Panel>(true);
		clipboard.attach(b, state => seen.push(state));

		// Panel A initiated the paste, then closed before it finished.
		const remaining: TClipboardState = { items: [clipboardEntry('a.txt')], isCut: true };
		clipboard.set(a, remaining);
		assert.strictEqual(clipboard.get(b), remaining);
		assert.deepEqual(seen, [remaining]);

		// With no panels left, a late write cannot resurrect a stale clipboard.
		clipboard.detach(b);
		clipboard.set(a, remaining);
		const c: Panel = { name: 'c' };
		clipboard.attach(c, () => undefined);
		assert.isUndefined(clipboard.get(c));
	});

	test('readRecursiveGroups(): empty folders are opt-in', async () => {
		// The suite can run without activating the extension; the scan reads
		// the supported image extension list from the extension manifest.
		const manifest = JSON.parse(
			await fs.readFile(path.resolve(__dirname, '../../../package.json'), 'utf8')
		);
		readPackageJSON({ extension: { packageJSON: manifest } } as unknown as vscode.ExtensionContext);
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fexp-rec-'));
		try {
			await fs.mkdir(path.join(dir, 'photos'), { recursive: true });
			await fs.mkdir(path.join(dir, 'nested', 'deep'), { recursive: true });
			await fs.mkdir(path.join(dir, 'empty'), { recursive: true });
			await fs.mkdir(path.join(dir, 'only-folders', 'leaf'), { recursive: true });
			await fs.writeFile(path.join(dir, 'root.txt'), 'root');
			await fs.writeFile(path.join(dir, 'photos', 'p.jpg'), 'photo');
			await fs.writeFile(path.join(dir, 'nested', 'deep', 'd.png'), 'deep');
			const root = vscode.Uri.file(dir);

			const defaultGroups = await readRecursiveGroups(root);
			const defaultLabels = defaultGroups
				.map(group => relativeFolderLabel(root.path, group.path))
				.sort();
			assert.deepEqual(defaultLabels, ['', 'nested/deep', 'photos']);
			for (const group of defaultGroups) {
				assert.isAtLeast(group.images.length, 1);
			}

			const withEmpty = (await readRecursiveGroups(root, undefined, {
				includeEmptyFolders: true,
			})).map(group => ({
				label: relativeFolderLabel(root.path, group.path),
				files: group.images.map(image => image.name).sort(),
			}));
			assert.deepEqual(withEmpty, [
				{ label: '', files: ['root.txt'] },
				{ label: 'empty', files: [] },
				{ label: 'nested', files: [] },
				{ label: 'nested/deep', files: ['d.png'] },
				{ label: 'only-folders', files: [] },
				{ label: 'only-folders/leaf', files: [] },
				{ label: 'photos', files: ['p.jpg'] },
			]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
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

	test('clampThumbnailConcurrency(): default 4, allowed range 1-12', () => {
		assert.strictEqual(DEFAULT_THUMBNAIL_CONCURRENCY, 4);
		assert.strictEqual(clampThumbnailConcurrency(4), 4);
		assert.strictEqual(clampThumbnailConcurrency(0), 1);
		assert.strictEqual(clampThumbnailConcurrency(-5), 1);
		assert.strictEqual(clampThumbnailConcurrency(1), 1);
		assert.strictEqual(clampThumbnailConcurrency(12), 12);
		assert.strictEqual(clampThumbnailConcurrency(13), 12);
		assert.strictEqual(clampThumbnailConcurrency(999), 12);
		assert.strictEqual(clampThumbnailConcurrency(6.9), 6);
		assert.strictEqual(clampThumbnailConcurrency(undefined), 4);
		assert.strictEqual(clampThumbnailConcurrency(NaN), 4);
		assert.strictEqual(clampThumbnailConcurrency('8'), 4);
	});

	test('resolveThumbnailSize(): snaps to the allowed grid/list tiers', () => {
		assert.deepStrictEqual([...GRID_THUMBNAIL_SIZES], [160, 192, 224, 256, 288, 320]);
		assert.deepStrictEqual([...LIST_THUMBNAIL_SIZES], [24, 32, 48, 64]);
		assert.strictEqual(DEFAULT_GRID_THUMBNAIL_PX, 256);
		assert.strictEqual(DEFAULT_LIST_THUMBNAIL_PX, 48);
		for (const px of GRID_THUMBNAIL_SIZES) {
			assert.strictEqual(resolveThumbnailSize('grid', px), px);
		}
		for (const px of LIST_THUMBNAIL_SIZES) {
			assert.strictEqual(resolveThumbnailSize('list', px), px);
		}
		assert.strictEqual(resolveThumbnailSize('grid', 1000), 320);
		assert.strictEqual(resolveThumbnailSize('grid', 1), 160);
		assert.strictEqual(resolveThumbnailSize('grid', 300), 288);
		assert.strictEqual(resolveThumbnailSize('grid', 240), 224);
		assert.strictEqual(resolveThumbnailSize('grid', undefined), 256);
		assert.strictEqual(resolveThumbnailSize('grid', NaN), 256);
		assert.strictEqual(resolveThumbnailSize('grid', '256'), 256);
		assert.strictEqual(resolveThumbnailSize('list', 100), 64);
		assert.strictEqual(resolveThumbnailSize('list', 20), 24);
		assert.strictEqual(resolveThumbnailSize('list', 40), 32);
	});

	test('ThumbnailStore: uses configured sizes and switches with setSizes', async () => {
		if (process.env.FEXP_SKIP_SHARP_TESTS === '1') {
			// Loading sharp's Linux prebuilt inside Electron crashes the extension
			// host on some CI runners (SIGSEGV); the workflow opts out explicitly.
			return;
		}
		type TSharpTest = {
			(input: object | Buffer): {
				png(): { toFile(path: string): Promise<unknown> },
				metadata(): Promise<{ width?: number, height?: number }>,
			},
		};
		const sharp = require('sharp') as TSharpTest;
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fexp-thumb-size-'));
		try {
			const storage = path.join(dir, 'storage');
			const sourcePath = path.join(dir, 'source.png');
			await sharp({
				create: {
					width: 512,
					height: 256,
					channels: 3,
					background: { r: 40, g: 120, b: 200 },
				},
			}).png().toFile(sourcePath);
			const context = {
				globalStorageUri: vscode.Uri.file(storage),
			} as unknown as vscode.ExtensionContext;
			const sourceUri = vscode.Uri.file(sourcePath);
			const store = new ThumbnailStore(context, DEFAULT_THUMBNAIL_CONCURRENCY, {
				gridPx: 288,
				listPx: 32,
			});

			const grid = await store.getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(grid);
			assert.ok(path.basename(grid!.fsPath).startsWith('grid-288.'));
			const gridMeta = await sharp(await fs.readFile(grid!.fsPath)).metadata();
			assert.strictEqual(gridMeta.width, 288);
			assert.strictEqual(gridMeta.height, 144);

			const list = await store.getOrCreate(sourceUri, 1000, 'list');
			assert.ok(list);
			assert.ok(path.basename(list!.fsPath).startsWith('list-32.'));
			const listMeta = await sharp(await fs.readFile(list!.fsPath)).metadata();
			assert.strictEqual(listMeta.width, 32);
			assert.strictEqual(listMeta.height, 16);

			store.setSizes({ gridPx: 160 });
			const smaller = await store.getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(smaller);
			assert.ok(path.basename(smaller!.fsPath).startsWith('grid-160.'));
			assert.notStrictEqual(smaller!.fsPath, grid!.fsPath);
			const smallerMeta = await sharp(await fs.readFile(smaller!.fsPath)).metadata();
			assert.strictEqual(smallerMeta.width, 160);
			assert.strictEqual(smallerMeta.height, 80);

			// A partial update keeps the other bucket's configured size.
			const listAgain = await store.getOrCreate(sourceUri, 1000, 'list');
			assert.strictEqual(listAgain?.fsPath, list?.fsPath);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test('ThumbnailStore: reuses cache only for the matching source fingerprint', async () => {
		if (process.env.FEXP_SKIP_SHARP_TESTS === '1') { return; }
		// Avoid sharp's type declarations (they require a newer @types/node).
		type TSharpTest = {
			(input: object | Buffer): {
				png(): { toFile(path: string): Promise<unknown> },
				metadata(): Promise<{ width?: number, height?: number }>,
			},
		};
		const sharp = require('sharp') as TSharpTest;
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fexp-thumb-'));
		try {
			const storage = path.join(dir, 'storage');
			const sourcePath = path.join(dir, 'source.png');
			await sharp({
				create: {
					width: 512,
					height: 256,
					channels: 3,
					background: { r: 200, g: 60, b: 60 },
				},
			}).png().toFile(sourcePath);
			const context = {
				globalStorageUri: vscode.Uri.file(storage),
			} as unknown as vscode.ExtensionContext;
			const sourceUri = vscode.Uri.file(sourcePath);
			const oldSource = new Date('2000-01-01T00:00:00Z');
			const olderSource = new Date('1999-01-01T00:00:00Z');
			const agedThumb = new Date('2010-01-01T00:00:00Z');
			await fs.utimes(sourcePath, oldSource, oldSource);

			const created = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(created);
			assert.ok(path.basename(created!.fsPath).startsWith('grid-256.'));
			const meta = await sharp(await fs.readFile(created!.fsPath)).metadata();
			assert.strictEqual(meta.width, 256);
			assert.strictEqual(meta.height, 128);
			const list = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'list');
			assert.ok(list);
			assert.ok(path.basename(list!.fsPath).startsWith('list-48.'));
			const listMeta = await sharp(await fs.readFile(list!.fsPath)).metadata();
			assert.strictEqual(listMeta.width, 48);
			assert.strictEqual(listMeta.height, 24);
			// Replace the cached bytes with a marker so regeneration is observable.
			const marker = Buffer.from('cached-marker');
			await fs.writeFile(created!.fsPath, marker);
			await fs.utimes(created!.fsPath, agedThumb, agedThumb);

			// Same source mtime/size: reuse the file and refresh its last-use mtime.
			const reused = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'grid');
			assert.strictEqual(reused?.fsPath, created?.fsPath);
			assert.deepStrictEqual(await fs.readFile(reused!.fsPath), marker);
			assert.ok(
				(await fs.stat(reused!.fsPath)).mtimeMs > agedThumb.getTime() + 1000,
				'cache reuse did not refresh the last-use mtime',
			);

			// Replacing the source with an older mtime must miss the cache: the
			// source fingerprint, not the local cache mtime, identifies the version.
			await fs.utimes(sourcePath, olderSource, olderSource);
			const replaced = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(replaced);
			assert.notStrictEqual(replaced!.fsPath, created!.fsPath);
			assert.notDeepEqual(await fs.readFile(replaced!.fsPath), marker);

			// mtime 0 (unknown timestamp) is never reused across instances.
			await fs.utimes(sourcePath, new Date(0), new Date(0));
			const zeroFirst = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(zeroFirst);
			await fs.writeFile(zeroFirst!.fsPath, marker);
			const zeroSecond = await new ThumbnailStore(context).getOrCreate(sourceUri, 1000, 'grid');
			assert.ok(zeroSecond);
			assert.notDeepEqual(await fs.readFile(zeroSecond!.fsPath), marker);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
