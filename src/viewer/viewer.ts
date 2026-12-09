import path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';
import { t, htmlLang } from '../i18n';
import { reporter } from '../telemetry';

export let disposable: vscode.Disposable;

export function activate(context: vscode.ExtensionContext) {
	reporter.sendTelemetryEvent('viewer.activate');

	const viewer = new ViewerWebview(context);
	disposable = vscode.window.registerCustomEditorProvider(
		ViewerWebview.viewType,
		viewer,
		{
			supportsMultipleEditorsPerDocument: true,
			webviewOptions: {
				retainContextWhenHidden: true,
			}
		},
	);
	context.subscriptions.push(disposable);
}

export function deactivate() {
	if (!disposable) { return; }
	disposable.dispose();
	reporter.sendTelemetryEvent('viewer.deactivate');
}

export class ViewerWebview implements vscode.CustomReadonlyEditorProvider {
	public static readonly viewType = 'fexp.viewer';

	constructor(private readonly context: vscode.ExtensionContext) { }

	public async openCustomDocument(uri: vscode.Uri) {
		return { uri, dispose: () => { } };
	}

	public async resolveCustomEditor(
		document: vscode.CustomDocument,
		webviewPanel: vscode.WebviewPanel,
	): Promise<void> {
		let imageFolderPath = path.posix.dirname(document.uri.path);
		if (/^\/[a-zA-Z]:$/.test(imageFolderPath)) { imageFolderPath += '/'; }
		const imageFolder = document.uri.with({
			path: imageFolderPath,
			query: '',
			fragment: '',
		});
		const localResourceRoots = [this.context.extensionUri, imageFolder];
		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			localResourceRoots.push(workspaceFolder.uri);
		}

		webviewPanel.webview.options = {
			enableScripts: true,
			enableForms: false,
			localResourceRoots,
		};
		const documentPath = webviewPanel.webview.asWebviewUri(document.uri).toString();
		webviewPanel.webview.html = getWebviewContent(this.context, webviewPanel.webview, documentPath);
	}
}

export function getWebviewContent(
	context: vscode.ExtensionContext,
	webview: vscode.Webview,
	imgSrc: string,
) {
	const styleHref = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "src", 'viewer', 'style.css'));
	const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "src", 'viewer', 'script.js'));

	return (
		`<!DOCTYPE html>
		<html lang="${htmlLang()}">
		<head>
			<meta charset="UTF-8">
			<meta name="viewport" content="width=device-width, initial-scale=1.0">
			<meta http-equiv="Content-Security-Policy" content="img-src ${webview.cspSource} https:; script-src 'nonce-${utils.nonce}'; style-src ${webview.cspSource};">
			<link href="${styleHref}" rel="stylesheet" />
			<script nonce="${utils.nonce}" src='https://unpkg.com/panzoom@9.4.0/dist/panzoom.min.js'></script>

			<title>${utils.escapeHtml(t('viewer.title'))}</title>
			</head>
		<body>
			<div id="container">
				<img id="image" src="${imgSrc}">
			</div>
				
			<script nonce="${utils.nonce}" src="${scriptUri}"></script>
		</body>
		</html>`
	);
}