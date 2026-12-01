import vscode from 'vscode';
import { assert } from 'chai';

import * as utils from '../../utils';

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
});