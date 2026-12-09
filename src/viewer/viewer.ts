import path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';
import { t, htmlLang } from '../i18n';
import { reporter } from '../telemetry';

export let disposable: vscode.Disposable;

type LinkedImage = { uri: vscode.Uri, name: string };

/** Gallery-side hook used to replay a selection that arrived before resolve. */
export type LinkedViewerOwner = {
	getLinkedImage?: () => LinkedImage | undefined;
};

type ViewerEntry = {
	panel: vscode.WebviewPanel;
	context: vscode.ExtensionContext;
	resourceRoots: vscode.Uri[];
	disposed: boolean;
	/** Image the gallery last asked this viewer to show. */
	shownUri: vscode.Uri;
	shownName: string;
	/** Image the webview is known to display (last delivery or HTML load). */
	deliveredUri: vscode.Uri;
	/** Whether the webview script has announced `POST.viewer.ready`. */
	ready: boolean;
	/** Gallery instance that linked this viewer (other panels must not retarget it). */
	owner?: LinkedViewerOwner;
};

/** Every resolved viewer, keyed by document URI, so a re-open can be adopted. */
const viewersByUri = new Map<string, ViewerEntry>();
/** Viewer opened from the gallery that follows gallery selection changes. */
let linkedViewer: ViewerEntry | undefined;
/** Image the next viewer editor opened for this URI should link to the gallery. */
let pendingLink: {
	uri: vscode.Uri,
	rootUri: vscode.Uri,
	owner?: LinkedViewerOwner,
} | undefined;
let pendingLinkTimer: ReturnType<typeof setTimeout> | undefined;
/** The gallery must call `vscode.open` right away; do not link later opens. */
const PENDING_LINK_TTL_MS = 10000;

function setPendingLink(link: NonNullable<typeof pendingLink>) {
	if (pendingLinkTimer) { clearTimeout(pendingLinkTimer); }
	pendingLink = link;
	pendingLinkTimer = setTimeout(() => {
		pendingLink = undefined;
		pendingLinkTimer = undefined;
	}, PENDING_LINK_TTL_MS);
	if (typeof pendingLinkTimer.unref === "function") { pendingLinkTimer.unref(); }
}

function clearPendingLink() {
	pendingLink = undefined;
	if (pendingLinkTimer) {
		clearTimeout(pendingLinkTimer);
		pendingLinkTimer = undefined;
	}
}

/**
 * Mark the viewer showing `uri` as the one that follows the gallery's
 * selection. Call this right before the open command: an already-resolved
 * viewer is adopted immediately, otherwise `resolveCustomEditor` links the
 * editor that is about to be created.
 */
export function prepareLinkedViewer(
	uri: vscode.Uri,
	rootUri: vscode.Uri,
	name: string,
	owner?: LinkedViewerOwner,
) {
	const existing = viewersByUri.get(uri.toString());
	if (existing && !existing.disposed) {
		existing.owner = owner;
		linkedViewer = existing;
		// `vscode.open` will reveal this tab rather than resolve a new editor.
		// Selection following may have swapped its image, so restore the
		// document's own image before revealing it.
		existing.shownUri = uri;
		existing.shownName = name;
		syncLinkedImage(existing);
		// A tab already in column Two is reused by `vscode.open`, so no
		// resolve will follow. Only a tab the user moved elsewhere can make
		// the open create a new editor that needs the handshake.
		if (existing.panel.viewColumn !== vscode.ViewColumn.Two) {
			setPendingLink({ uri, rootUri, owner });
		}
		return;
	}
	setPendingLink({ uri, rootUri, owner });
}

/**
 * Reveal the linked viewer if it already shows `uri`. The gallery then skips
 * `vscode.open`, which would otherwise add a duplicate tab: the editor
 * document URI never changes when selection following swaps the image.
 */
export function revealLinkedViewer(uri: vscode.Uri, owner?: LinkedViewerOwner) {
	const link = linkedViewer;
	if (!link || link.disposed || link.owner !== owner
		|| link.shownUri.toString() !== uri.toString()) {
		return false;
	}
	link.panel.reveal(vscode.ViewColumn.Two, true);
	syncLinkedImage(link);
	return true;
}

/**
 * Show `uri` in the linked viewer without opening another editor tab. The
 * gallery calls this when the selection moves to another image.
 */
export function showLinkedImage(uri: vscode.Uri, name: string, owner?: LinkedViewerOwner) {
	const link = linkedViewer;
	if (!link || link.disposed || link.owner !== owner) { return; }
	link.shownUri = uri;
	link.shownName = name;
	syncLinkedImage(link);
}

/**
 * Deliver `shownUri` to the viewer if it differs from what the webview is
 * known to display. A hidden webview or one whose script is still loading
 * silently rejects the message; the next ready/visibility event retries.
 */
function syncLinkedImage(link: ViewerEntry) {
	if (!link.ready || link.disposed) { return; }
	const uri = link.shownUri;
	if (link.deliveredUri.toString() === uri.toString()) { return; }
	const name = link.shownName;

	// Recursive selections stay under the gallery root, which the linked
	// viewer already allows. Navigating the gallery elsewhere can select an
	// image outside that root; widen the roots then, which makes VS Code
	// rebuild the webview document, so regenerate its HTML with the new image.
	const reloaded = ensureResourceRoot(link, uri);
	const src = link.panel.webview.asWebviewUri(uri).toString();
	// Custom editor tabs are normally labelled after their document; keep the
	// label in sync with the image actually shown.
	link.panel.title = name;

	if (reloaded) {
		// Changing options reloads the webview; its HTML already carries the
		// new image, so mark it delivered and wait for the new ready event.
		link.ready = false;
		link.deliveredUri = uri;
		link.panel.webview.html = getWebviewContent(link.context, link.panel.webview, src);
		return;
	}
	void link.panel.webview.postMessage({ command: 'POST.viewer.setImage', src }).then(
		delivered => {
			if (delivered) { link.deliveredUri = uri; }
		},
		() => { /* disposed mid-flight; the next sync retries if still needed */ },
	);
}

function handleViewerReady(entry: ViewerEntry) {
	if (entry.disposed) { return; }
	entry.ready = true;
	syncLinkedImage(entry);
}

/** Widen the linked viewer's roots when `uri` is outside them. */
function ensureResourceRoot(link: ViewerEntry, uri: vscode.Uri) {
	// The gallery root and the original image folder are plain folders, so
	// test the image itself first: it is usually already covered even though
	// its drive anchor is not.
	if (link.resourceRoots.some(root => utils.isEqualOrParentUri(uri, root))) {
		return false;
	}
	// `getResourceAnchor()` is for folders: on a non-file scheme it returns the
	// URI unchanged, which would make an image file its own root and force a
	// rebuild for every sibling image. Use the containing folder there instead;
	// file schemes keep the drive/share anchor so one rebuild covers the tree.
	const rootToAdd = uri.scheme === "file"
		? utils.getResourceAnchor(uri)
		: utils.getParentUri(uri) ?? uri;
	link.resourceRoots = link.resourceRoots.filter(
		root => !utils.isEqualOrParentUri(root, rootToAdd),
	);
	link.resourceRoots.push(rootToAdd);
	link.panel.webview.options = {
		...link.panel.webview.options,
		localResourceRoots: [...link.resourceRoots],
	};
	return true;
}

function registerViewer(
	panel: vscode.WebviewPanel,
	context: vscode.ExtensionContext,
	roots: vscode.Uri[],
	uriKey: string,
	documentUri: vscode.Uri,
) {
	const entry: ViewerEntry = {
		panel,
		context,
		resourceRoots: [...roots],
		disposed: false,
		shownUri: documentUri,
		shownName: utils.getUriName(documentUri),
		deliveredUri: documentUri,
		ready: false,
	};
	viewersByUri.set(uriKey, entry);
	panel.webview.onDidReceiveMessage(message => {
		if (message && message.command === 'POST.viewer.ready') { handleViewerReady(entry); }
	});
	panel.onDidChangeViewState(() => {
		// A background webview drops messages, and a message may have raced
		// with the view becoming visible; retry whenever it is shown again.
		if (panel.visible) { syncLinkedImage(entry); }
	});
	panel.onDidDispose(() => {
		entry.disposed = true;
		if (viewersByUri.get(uriKey) === entry) { viewersByUri.delete(uriKey); }
		if (linkedViewer === entry) { linkedViewer = undefined; }
	});
	return entry;
}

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
		// The viewer opened from a gallery follows that gallery's selection;
		// allow resources under its root up front so later selections load
		// without rebuilding the webview document.
		const pending = pendingLink;
		const linked = pending && pending.uri.toString() === document.uri.toString()
			? pending : undefined;
		const localResourceRoots = [this.context.extensionUri, imageFolder];
		if (linked) { localResourceRoots.push(linked.rootUri); }
		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			localResourceRoots.push(workspaceFolder.uri);
		}

		webviewPanel.webview.options = {
			enableScripts: true,
			enableForms: false,
			localResourceRoots,
		};
		// Register the ready handshake before the HTML loads, so a viewer that
		// finishes loading immediately never misses it.
		const entry = registerViewer(
			webviewPanel, this.context, localResourceRoots, document.uri.toString(), document.uri,
		);
		if (linked) {
			clearPendingLink();
			entry.owner = linked.owner;
			linkedViewer = entry;
			// The gallery may have moved the selection while this editor was
			// resolving (vscode.open is async). Replay its latest image; a
			// selectionChanged that arrived before linkage had nowhere to go.
			const follow = linked.owner?.getLinkedImage?.();
			if (follow) {
				entry.shownUri = follow.uri;
				entry.shownName = follow.name;
			}
		}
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