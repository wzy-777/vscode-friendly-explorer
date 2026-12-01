import path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';
import { TImage, TImageGroup, TFolder, TSortValue, TSubfolder, TViewMode } from 'custom_typings';
import CustomSorter from './sorter';
import HTMLProvider from '../html_provider';
import { reporter } from '../telemetry';

export let disposable: vscode.Disposable;

export function activate(context: vscode.ExtensionContext) {
	const command = vscode.commands.registerCommand('fexp.openGallery',
		async (galleryFolder?: vscode.Uri) => {
			const resolved = await resolveRootFolder(galleryFolder);
			if (!resolved.root) {
				if (!resolved.canceled) {
					vscode.window.showErrorMessage(
						"Friendly File Explorer: Working folder not found, open a folder and try again"
					);
				}
				return;
			}

			const root = resolved.root;
			const gallery = new GalleryWebview(context, root);
			try {
				await gallery.createPanel();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				vscode.window.showErrorMessage(
					`Friendly File Explorer: Failed to open "${utils.getUriName(root)}": ${message}`
				);
			}
		});
	disposable = command;
	context.subscriptions.push(disposable);
	reporter.sendTelemetryEvent('gallery.activate');
}

export function deactivate() {
	if (!disposable) { return; }
	disposable.dispose();
	reporter.sendTelemetryEvent('gallery.deactivate');
}

async function resolveRootFolder(galleryFolder?: vscode.Uri): Promise<{
	root?: vscode.Uri,
	canceled: boolean,
}> {
	if (galleryFolder) { return { root: galleryFolder, canceled: false }; }

	const workspaceFolders = vscode.workspace.workspaceFolders;
	if (!workspaceFolders || workspaceFolders.length === 0) {
		return { canceled: false };
	}
	if (workspaceFolders.length === 1) {
		return { root: workspaceFolders[0].uri, canceled: false };
	}

	const picked = await vscode.window.showWorkspaceFolderPick({
		placeHolder: "Select a folder to open in Friendly File Explorer",
	});
	return { root: picked?.uri, canceled: !picked };
}

type TItem = {
	id: string,
	kind: "folder" | "image",
	name: string,
	uri: vscode.Uri,
};

/** How many stat requests are in flight at once. Keeps the file-service RPC channel responsive. */
const STAT_CONCURRENCY = 32;
/** How many stat results are grouped into one metadata message to the webview. */
const STAT_BATCH_SIZE = 200;

class GalleryWebview {
	private readonly customSorter = new CustomSorter();
	private contents: TFolder | undefined;
	private recursiveGroups: TImageGroup[] = [];
	private viewMode: TViewMode = "grid";
	private panel!: vscode.WebviewPanel;
	private watcher: vscode.FileSystemWatcher | undefined;
	private watcherDisposables: vscode.Disposable[] = [];
	private disposables: vscode.Disposable[] = [];
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private refreshing = false;
	private refreshQueued = false;
	private disposed = false;
	private navigationQueue: Promise<void> = Promise.resolve();
	private navigationPending = 0;
	private contentGeneration = 0;
	private contentsGeneration = 0;
	private contentsReady: Promise<void> = Promise.resolve();
	private scanCancellation: vscode.CancellationTokenSource | undefined;
	private changedUris = new Set<string>();
	private knownMtimes = new Map<string, number>();
	private statsGeneration = -1;
	private contentPosted = false;
	private htmlProvider: HTMLProvider | undefined;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private rootUri: vscode.Uri,
	) { }

	private title() {
		return `Friendly File Explorer: ${utils.getUriName(this.rootUri)}`;
	}

	/**
	 * Up navigation stays inside the workspace folder. This keeps all shown
	 * resources inside the panel's localResourceRoots; opening a folder outside
	 * any workspace treats that folder as the root.
	 */
	private canNavigateUp() {
		if (!utils.getParentUri(this.rootUri)) { return false; }
		const workspaceFolder = vscode.workspace.getWorkspaceFolder(this.rootUri);
		if (!workspaceFolder) { return false; }
		return workspaceFolder.uri.toString() !== this.rootUri.toString();
	}

	private sortFolder(folder: TFolder, valueName?: TSortValue, ascending?: boolean): TFolder {
		const sorted = this.customSorter.sort(
			{ folders: folder.subfolders, images: folder.images },
			valueName,
			ascending,
		);
		return { ...folder, subfolders: sorted.folders, images: sorted.images };
	}

	private getActiveImages(): TImage[] {
		if (this.viewMode === "recursive") {
			return this.recursiveGroups.flatMap(group => group.images);
		}
		return this.contents?.images ?? [];
	}

	private getActiveFolderCount() {
		if (this.viewMode === "recursive") { return this.recursiveGroups.length; }
		return this.contents?.subfolders.length ?? 0;
	}

	private findImageById(itemId: unknown) {
		return this.getActiveImages().find(image => image.id === itemId);
	}

	private getProvider(webview: vscode.Webview) {
		if (!this.htmlProvider) {
			this.htmlProvider = new HTMLProvider(this.context, webview);
		}
		return this.htmlProvider;
	}

	public async createPanel() {
		const startTime = Date.now();

		vscode.commands.executeCommand('setContext', 'ext.viewType', 'fexp.gallery');
		const localResourceRoots = [this.context.extensionUri, this.rootUri];
		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			localResourceRoots.push(workspaceFolder.uri);
		}
		this.panel = vscode.window.createWebviewPanel(
			'fexp.gallery',
			this.title(),
			vscode.ViewColumn.One,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots,
			}
		);
		this.panel.webview.html = new HTMLProvider(this.context, this.panel.webview).fullHTML();
		this.panel.webview.onDidReceiveMessage(
			message => { void this.messageListener(message, this.panel.webview); },
			undefined,
			this.disposables,
		);
		this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
		this.createFileWatcher();

		// Do not block the panel on a full scan: show the loading state and
		// start listing immediately. The webview asks for content when ready.
		this.contentsReady = this.loadInitialContents(startTime);
	}

	/**
	 * Fast first phase: one readDirectory call, no per-entry stat. Metadata is
	 * streamed later by startStats().
	 */
	private async loadInitialContents(startTime: number) {
		const generation = ++this.contentGeneration;
		try {
			const folder = await utils.readFolder(this.rootUri);
			if (this.disposed || generation !== this.contentGeneration) { return; }

			this.contents = this.sortFolder(folder);
			this.contentsGeneration = generation;

			// Size statistics are reported by gallery.statsLoaded once the
			// background stat pass finishes; they are unknown here by design.
			reporter.sendTelemetryEvent('gallery.createPanel', {}, {
				"duration": Date.now() - startTime,
				"folderCount": this.contents.subfolders.length,
				"imageCount": this.contents.images.length,
			});
		} catch (error) {
			// Keep the panel usable instead of leaving it stuck on "Loading…".
			if (!this.disposed && generation === this.contentGeneration) {
				this.contents = utils.createFolderStub(this.rootUri);
				this.contentsGeneration = generation;
			}
			this.showError(error);
		}
	}

	private async messageListener(message: Record<string, any>, webview: vscode.Webview) {
		if (this.disposed) { return; }
		const telemetryPrefix = "gallery.messageListener";
		switch (message.command) {
			case "POST.gallery.openImageViewer": {
				const image = this.findImageById(message.itemId);
				if (!image) { return; }
				const preview = message.preview === true;
				void vscode.commands.executeCommand(
					'vscode.open',
					image.uri,
					{
						preserveFocus: false,
						preview,
						viewColumn: vscode.ViewColumn.Two,
					},
				);
				reporter.sendTelemetryEvent(`${telemetryPrefix}.openImageViewer`, {
					'preview': preview.toString(),
				});
				break;
			}

			case "POST.gallery.requestSort": {
				await this.contentsReady;
				if (this.disposed || !this.contents) { return; }
				const valueName = this.validSortValue(message.valueName);
				const ascending = typeof message.ascending === "boolean"
					? message.ascending : this.customSorter.ascending;
				if (this.viewMode === "recursive") {
					this.recursiveGroups = this.customSorter.sortRecursive(
						this.recursiveGroups, valueName, ascending
					);
				} else {
					this.contents = this.sortFolder(this.contents, valueName, ascending);
				}
				reporter.sendTelemetryEvent(`${telemetryPrefix}.requestSort`, {
					'valueName': this.customSorter.valueName,
					'ascending': this.customSorter.ascending.toString(),
				});
				// Send only the new order: the webview reuses the elements it
				// already has instead of receiving all item HTML again.
				this.postOrder(webview);
				break;
			}

			case "POST.gallery.requestContentDOMs": {
				await this.contentsReady;
				if (this.disposed) { return; }
				if (!this.postContent(webview)) { return; }
				this.startStats(webview, this.contentGeneration);
				this.sendContentTelemetry(telemetryPrefix);
				break;
			}

			case "POST.gallery.setViewMode": {
				const nextMode: TViewMode = message.viewMode === "list" ? "list"
					: message.viewMode === "recursive" ? "recursive" : "grid";
				const previousMode = this.viewMode;
				this.viewMode = nextMode;
				reporter.sendTelemetryEvent(`${telemetryPrefix}.setViewMode`, {
					'viewMode': this.viewMode,
				});
				await this.contentsReady;
				if (this.disposed) { return; }

				const crossesRecursive = (previousMode === "recursive") !== (nextMode === "recursive");
				if (crossesRecursive) {
					// The recursive view needs a different scan and watcher glob.
					this.createFileWatcher();
					await this.refresh(webview);
				} else if ((previousMode === "grid" || previousMode === "list")
					&& (nextMode === "grid" || nextMode === "list")) {
					// grid <-> list share the same data; just re-render.
					// If the first response has not gone out yet, the pending
					// requestContentDOMs will render in the new mode.
					if (this.contentPosted) { this.postContent(webview); }
				}
				break;
			}

			case "POST.gallery.navigate": {
				const folderId = message.folderId;
				this.queueNavigation(webview, async () => {
					const folder = this.contents?.subfolders.find(folder => folder.id === folderId)
						?? this.recursiveGroups.find(group => group.id === folderId);
					if (folder) { await this.navigateTo(folder.uri, webview, "into"); }
					else { this.postError(webview); } // the entry vanished; clear the loading state
				});
				break;
			}

			case "POST.gallery.navigateUp": {
				this.queueNavigation(webview, async () => {
					if (!this.canNavigateUp()) { return; }
					const parent = utils.getParentUri(this.rootUri);
					if (parent) { await this.navigateTo(parent, webview, "up"); }
				});
				break;
			}

			case "POST.gallery.refresh":
				reporter.sendTelemetryEvent(`${telemetryPrefix}.refresh`);
				// Let an in-flight user navigation finish first instead of
				// cancelling it with a full rescan of the previous folder.
				await this.navigationQueue;
				if (this.disposed) { return; }
				await this.refresh(webview);
				break;

			case "POST.gallery.deleteItems":
				await this.deleteItems(Array.isArray(message.ids) ? message.ids : [], webview);
				break;

			case "POST.gallery.moveItems":
				await this.moveItems(
					Array.isArray(message.ids) ? message.ids : [],
					message.targetFolderId,
					webview,
				);
				break;
		}
	}

	private validSortValue(value: unknown): TSortValue | undefined {
		return (value === "name" || value === "ext" || value === "size"
			|| value === "ctime" || value === "mtime") ? value : undefined;
	}

	private isStatDependentSort(valueName: TSortValue) {
		return valueName === "size" || valueName === "mtime" || valueName === "ctime";
	}

	private queueNavigation(webview: vscode.Webview, action: () => Promise<void>) {
		if (this.disposed) { return; }
		this.navigationPending++;
		this.navigationQueue = this.navigationQueue
			.then(action)
			.catch(error => this.showError(error))
			.then(() => {
				this.navigationPending--;
				this.drainQueuedRefresh();
			});
	}

	/** Run a refresh that was deferred because a navigation was in flight. */
	private drainQueuedRefresh() {
		if (!this.refreshQueued || this.disposed || this.navigationPending > 0) { return; }
		this.refreshQueued = false;
		void this.refresh(this.panel.webview);
	}

	private sendContentTelemetry(telemetryPrefix: string) {
		const images = this.getActiveImages();
		// Size statistics are reported by gallery.statsLoaded once the stat
		// pass finishes; they are unknown at first-content time.
		reporter.sendTelemetryEvent(`${telemetryPrefix}.requestContentDOMs`, {}, {
			"folderCount": this.getActiveFolderCount(),
			"imageCount": images.length,
		});
	}

	/**
	 * Post the current listing (names/ids only for the first response). Returns
	 * false when the data no longer matches the active generation.
	 */
	private postContent(webview: vscode.Webview) {
		if (this.disposed || !this.contents) { return false; }
		if (this.contentsGeneration !== this.contentGeneration) { return false; }
		if (this.viewMode === "recursive") {
			this.postRecursiveContent(webview);
			this.contentPosted = true;
			return true;
		}

		const provider = this.getProvider(webview);
		const folders = Object.fromEntries(this.contents.subfolders.map(folder => [folder.id, {
			html: provider.folderItemHTML(folder, this.viewMode),
		}]));
		const images = Object.fromEntries(this.contents.images.map(image => [image.id, {
			html: provider.imageItemHTML(image, this.viewMode),
		}]));

		webview.postMessage({
			command: "POST.gallery.responseContentDOMs",
			content: JSON.stringify({
				generation: this.contentGeneration,
				root: {
					name: this.contents.name,
					path: this.contents.path,
					canGoUp: this.canNavigateUp(),
				},
				viewMode: this.viewMode,
				sort: {
					valueName: this.customSorter.valueName,
					ascending: this.customSorter.ascending,
				},
				folders,
				images,
			}),
		});
		this.contentPosted = true;
		return true;
	}

	private postRecursiveContent(webview: vscode.Webview) {
		if (!this.contents) { return; }
		const provider = this.getProvider(webview);
		const groups = Object.fromEntries(this.recursiveGroups.map(group => {
			const label = utils.getRelativeFolderLabel(this.rootUri, group.uri);
			return [group.id, {
				barHtml: provider.folderBarHTML(group, label),
				label,
				images: Object.fromEntries(group.images.map(image => [image.id, {
					html: provider.imageItemHTML(image, "grid"),
				}])),
			}];
		}));

		webview.postMessage({
			command: "POST.gallery.responseContentDOMs",
			content: JSON.stringify({
				generation: this.contentGeneration,
				root: {
					name: this.contents.name,
					path: this.contents.path,
					canGoUp: this.canNavigateUp(),
				},
				viewMode: this.viewMode,
				sort: {
					valueName: this.customSorter.valueName,
					ascending: this.customSorter.ascending,
				},
				folders: {},
				images: {},
				groups,
			}),
		});
	}

	/** Send the current sort order; the webview reorders its existing elements. */
	private postOrder(webview: vscode.Webview) {
		if (this.disposed) { return; }
		if (this.viewMode === "recursive") {
			webview.postMessage({
				command: "POST.gallery.responseOrder",
				generation: this.contentGeneration,
				viewMode: this.viewMode,
				folders: [],
				images: [],
				groups: this.recursiveGroups.map(group => ({
					id: group.id,
					images: group.images.map(image => image.id),
				})),
			});
			return;
		}
		if (!this.contents) { return; }
		webview.postMessage({
			command: "POST.gallery.responseOrder",
			generation: this.contentGeneration,
			viewMode: this.viewMode,
			folders: this.contents.subfolders.map(folder => folder.id),
			images: this.contents.images.map(image => image.id),
			groups: [],
		});
	}

	private async refresh(webview: vscode.Webview) {
		if (this.disposed) { return; }
		// Let user navigation win: defer the rescan until the queue drains.
		if (this.navigationPending > 0) {
			this.refreshQueued = true;
			return;
		}
		if (this.refreshing) {
			this.refreshQueued = true;
			return;
		}
		this.refreshing = true;
		const generation = ++this.contentGeneration;
		const rootUri = this.rootUri;
		const recursive = this.viewMode === "recursive";
		const token = this.beginScan();
		// Snapshot pending watcher changes. Events that arrive during this scan
		// are collected in a fresh set and trigger the next refresh.
		const changedSnapshot = this.changedUris;
		this.changedUris = new Set();
		const restoreChanged = () => {
			for (const uri of changedSnapshot) { this.changedUris.add(uri); }
		};
		const isStale = () => this.disposed
			|| generation !== this.contentGeneration
			|| recursive !== (this.viewMode === "recursive")
			|| rootUri.toString() !== this.rootUri.toString();
		try {
			const previousMtimes = this.getPreviousImageMtimes();
			if (recursive) {
				const groups = await utils.readRecursiveGroups(rootUri, token);
				if (isStale()) { restoreChanged(); return; }
				this.recursiveGroups = this.customSorter.sortRecursive(groups);
				this.contentsGeneration = generation;
				if (this.postContent(webview)) {
					this.startStats(webview, generation, previousMtimes, changedSnapshot);
				}
			} else {
				const folder = await utils.readFolder(rootUri);
				if (isStale()) { restoreChanged(); return; }
				this.contents = this.sortFolder(folder);
				this.contentsGeneration = generation;
				if (this.postContent(webview)) {
					this.startStats(webview, generation, previousMtimes, changedSnapshot);
				}
			}
		} catch (error) {
			restoreChanged();
			if (!token.isCancellationRequested) {
				if (generation === this.contentGeneration) {
					this.resyncAfterFailedScan(webview, generation);
				}
				this.showError(error);
			}
		} finally {
			this.refreshing = false;
			this.drainQueuedRefresh();
		}
	}

	private getPreviousImageMtimes() {
		const mtimes = new Map<string, number>();
		for (const image of this.getActiveImages()) {
			if (image.statsLoaded) { mtimes.set(image.id, image.mtime); }
		}
		return mtimes;
	}

	/**
	 * Stat the active entries in the background and stream metadata in batches.
	 * Stats do not block the panel or navigation; a newer generation cancels them.
	 */
	private startStats(
		webview: vscode.Webview,
		generation: number,
		previousMtimes?: Map<string, number>,
		forceChangedUris?: Set<string>,
	) {
		if (this.disposed || generation !== this.contentGeneration) { return; }
		if (this.statsGeneration === generation) { return; }
		this.statsGeneration = generation;

		const viewMode = this.viewMode;
		const images = this.getActiveImages();
		const folders = viewMode === "recursive" ? [] : (this.contents?.subfolders ?? []);
		const imageById = new Map(images.map(image => [image.id, image]));
		const folderById = new Map(folders.map(folder => [folder.id, folder]));
		const targets: utils.TStatTarget[] = [
			...images.map(image => ({ id: image.id, kind: "image" as const, uri: image.uri })),
			...folders.map(folder => ({ id: folder.id, kind: "folder" as const, uri: folder.uri })),
		];
		const isCancelled = () => this.disposed || generation !== this.contentGeneration;
		const wasChanged = (image: TImage) => (forceChangedUris !== undefined
			&& forceChangedUris.size > 0
			&& forceChangedUris.has(image.uri.toString()));
		const startedAt = Date.now();

		void utils.statAll(targets, (results, done) => {
			if (isCancelled()) { return; }

			const imageMetadata: Record<string, {
				size: number, mtime: number, ctime: number, changed: boolean,
			}> = {};
			const folderMetadata: Record<string, { mtime: number, ctime: number }> = {};

			for (const result of results) {
				if (!result.stat) { continue; }
				if (result.kind === "image") {
					const image = imageById.get(result.id);
					if (!image) { continue; }
					// Known mtimes survive scans whose stat pass was interrupted,
					// so an external edit is still detected on the next refresh.
					const previousMtime = previousMtimes?.get(image.id)
						?? this.knownMtimes.get(image.id);
					image.size = result.stat.size;
					image.mtime = result.stat.mtime;
					image.ctime = result.stat.ctime;
					image.statsLoaded = true;
					this.knownMtimes.set(image.id, image.mtime);
					imageMetadata[image.id] = {
						size: image.size,
						mtime: image.mtime,
						ctime: image.ctime,
						changed: wasChanged(image)
							|| (previousMtime !== undefined && previousMtime !== image.mtime),
					};
				} else {
					const folder = folderById.get(result.id);
					if (!folder) { continue; }
					folder.mtime = result.stat.mtime;
					folder.ctime = result.stat.ctime;
					folder.statsLoaded = true;
					folderMetadata[folder.id] = {
						mtime: folder.mtime,
						ctime: folder.ctime,
					};
				}
			}

			webview.postMessage({
				command: "POST.gallery.responseMetadata",
				generation,
				images: imageMetadata,
				folders: folderMetadata,
				done,
			});
			if (!done) { return; }

			// Size/time sorts depend on the metadata that just finished loading.
			if (this.isStatDependentSort(this.customSorter.valueName)) {
				if (viewMode === "recursive") {
					this.recursiveGroups = this.customSorter.sortRecursive(this.recursiveGroups);
				} else if (this.contents) {
					this.contents = this.sortFolder(this.contents);
				}
				this.postOrder(webview);
			}

			const imageSizeStat = utils.getImageSizeStat(
				images.filter(image => image.statsLoaded)
			);
			reporter.sendTelemetryEvent("gallery.statsLoaded", { "viewMode": viewMode }, {
				"duration": Date.now() - startedAt,
				"folderCount": folders.length,
				"imageCount": images.length,
				"imageSizeMean": imageSizeStat.mean,
				"imageSizeStd": imageSizeStat.std,
			});
		}, {
			concurrency: STAT_CONCURRENCY,
			batchSize: STAT_BATCH_SIZE,
			isCancelled,
		}).catch(error => this.showError(error));
	}

	private async navigateTo(uri: vscode.Uri, webview: vscode.Webview, direction: "into" | "up") {
		if (this.disposed) { return; }
		const generation = ++this.contentGeneration;
		const token = this.beginScan();
		const recursive = this.viewMode === "recursive";
		const changedSnapshot = new Set(this.changedUris);
		const previousMtimes = this.getPreviousImageMtimes();
		this.clearScheduledRefresh();

		let folder: TFolder;
		let groups: TImageGroup[] | undefined;
		try {
			if (recursive) {
				// The recursive view only needs the root name/path from this.contents.
				groups = await utils.readRecursiveGroups(uri, token);
				folder = utils.createFolderStub(uri);
			} else {
				folder = await utils.readFolder(uri);
			}
		} catch (error) {
			if (!token.isCancellationRequested) {
				if (generation === this.contentGeneration) {
					this.resyncAfterFailedScan(webview, generation);
				}
				this.showError(error);
			}
			return;
		}

		// A newer scan or a view-mode change that crosses the recursive boundary
		// supersedes this navigation.
		if (this.disposed || generation !== this.contentGeneration) { return; }
		if (recursive !== (this.viewMode === "recursive")) { return; }

		this.rootUri = uri;
		this.contents = recursive ? folder : this.sortFolder(folder);
		if (groups) {
			this.recursiveGroups = this.customSorter.sortRecursive(groups);
		}
		this.contentsGeneration = generation;
		this.panel.title = this.title();
		if (this.postContent(webview)) {
			// Pending change events may belong to the new subtree; pass them
			// through so their thumbnails are refreshed instead of discarded.
			this.startStats(webview, generation, previousMtimes, changedSnapshot);
		}
		this.createFileWatcher();
		reporter.sendTelemetryEvent("gallery.messageListener.navigate", { "direction": direction });
	}

	private beginScan() {
		this.scanCancellation?.cancel();
		this.scanCancellation?.dispose();
		this.scanCancellation = new vscode.CancellationTokenSource();
		return this.scanCancellation.token;
	}

	private clearScheduledRefresh() {
		if (!this.refreshTimer) { return; }
		clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	}

	private scheduleRefresh() {
		if (this.disposed) { return; }
		// Defer watcher rescans while a user navigation is in flight so they
		// cannot cancel it; drainQueuedRefresh() runs one after it finishes.
		if (this.navigationPending > 0) {
			this.refreshQueued = true;
			return;
		}
		if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			if (this.disposed) { return; }
			if (this.navigationPending > 0) {
				this.refreshQueued = true;
				return;
			}
			void this.refresh(this.panel.webview);
		}, 250);
	}

	private createFileWatcher() {
		this.watcher?.dispose();
		this.watcherDisposables.forEach(disposable => disposable.dispose());
		this.watcherDisposables = [];
		// A pending refresh belongs to the previous root/watcher.
		this.clearScheduledRefresh();

		const pattern = this.viewMode === "recursive" ? utils.getImageGlob() : '*';
		this.watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(this.rootUri, pattern)
		);
		const onChange = (changeType: "create" | "delete" | "change", uri: vscode.Uri) => {
			if (changeType === "change") {
				// Force the thumbnail reload even if the previous mtime was never recorded.
				this.changedUris.add(uri.toString());
			}
			reporter.sendTelemetryEvent("gallery.createFileWatcher.change", {
				"changeType": changeType,
			}, {
				"folderCount": this.getActiveFolderCount(),
				"imageCount": this.getActiveImages().length,
			});
			this.scheduleRefresh();
		};
		this.watcher.onDidCreate(uri => onChange("create", uri), undefined, this.watcherDisposables);
		this.watcher.onDidDelete(uri => onChange("delete", uri), undefined, this.watcherDisposables);
		this.watcher.onDidChange(uri => onChange("change", uri), undefined, this.watcherDisposables);
	}

	private resolveItems(ids: unknown[]): TItem[] {
		const idSet = new Set(ids.filter((id): id is string => typeof id === "string"));
		const items: TItem[] = [];
		const seen = new Set<string>();

		for (const image of this.getActiveImages()) {
			if (idSet.has(image.id) && !seen.has(image.id)) {
				seen.add(image.id);
				items.push({ id: image.id, kind: "image", name: image.name, uri: image.uri });
			}
		}

		// groups in the recursive view are headers, not selectable folder items
		if (this.viewMode !== "recursive" && this.contents) {
			for (const folder of this.contents.subfolders) {
				if (idSet.has(folder.id)) {
					items.push({ id: folder.id, kind: "folder", name: folder.name, uri: folder.uri });
				}
			}
		}
		return items;
	}

	private async deleteItems(ids: unknown[], webview: vscode.Webview) {
		const items = this.resolveItems(ids);
		if (items.length === 0) { return; }

		// In a remote workspace the extension host sees remote files as `file:`
		// URIs (VS Code maps them to `vscode-remote:` on the UI side), but that
		// provider has no trash capability. Only local workspaces use the OS
		// trash; remote workspaces always delete permanently.
		const isRemote = (vscode.env.remoteName ?? "").length > 0;
		const enableTrash = vscode.workspace.getConfiguration('files').get<boolean>('enableTrash', true);
		const useTrash = enableTrash && !isRemote
			&& items.every(item => item.uri.scheme === "file");
		const verb = useTrash ? "Delete" : "Permanently Delete";

		const names = items.slice(0, 10).map(
			item => `${item.kind === "folder" ? "Folder" : "Image"}: ${item.name}`
		);
		if (items.length > 10) { names.push(`...and ${items.length - 10} more`); }
		const detailLines = [
			useTrash
				? "Selected items will be moved to the system Trash / Recycle Bin."
				: "Selected items will be permanently deleted. This cannot be undone.",
			...(items.some(item => item.kind === "folder")
				? ["Folders are deleted recursively, including any non-image files."] : []),
			"",
			...names,
		];
		const detail = detailLines.join("\n");

		const confirmation = await vscode.window.showWarningMessage(
			`${verb} ${items.length} item${items.length === 1 ? "" : "s"}?`,
			{ modal: true, detail },
			verb,
		);
		reporter.sendTelemetryEvent("gallery.messageListener.deleteItems", {
			"useTrash": useTrash.toString(),
			"confirmed": (confirmation === verb).toString(),
		}, {
			"itemCount": items.length,
			"folderCount": items.filter(item => item.kind === "folder").length,
			"imageCount": items.filter(item => item.kind === "image").length,
		});
		if (confirmation !== verb) { return; }

		const errors: string[] = [];
		for (const item of items) {
			try {
				await vscode.workspace.fs.delete(item.uri, {
					recursive: item.kind === "folder",
					useTrash,
				});
			} catch (error) {
				errors.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		await this.refresh(webview);
		if (errors.length > 0) {
			vscode.window.showErrorMessage(
				`Friendly File Explorer: Failed to delete ${errors.length} item(s): ${errors.join("; ")}`
			);
		}
	}

	private async moveItems(ids: unknown[], targetFolderId: unknown, webview: vscode.Webview) {
		const target: TSubfolder | TImageGroup | undefined = this.viewMode === "recursive"
			? this.recursiveGroups.find(group => group.id === targetFolderId)
			: this.contents?.subfolders.find(folder => folder.id === targetFolderId);
		if (!target) { return; }

		let items = this.resolveItems(ids);
		if (items.length === 0) { return; }
		if (items.some(item => item.id === target.id)) {
			vscode.window.showErrorMessage("Friendly File Explorer: A folder cannot be moved into itself.");
			return;
		}

		// in the recursive view a group header is a drop target; ignore images
		// that already live in that folder
		items = items.filter(item => path.posix.dirname(item.uri.path) !== target.uri.path);
		if (items.length === 0) { return; }

		const conflicts: string[] = [];
		const destinations = new Set<string>();
		for (const item of items) {
			const destination = vscode.Uri.joinPath(target.uri, item.name);
			const destinationKey = destination.toString();
			if (destinations.has(destinationKey)) {
				conflicts.push(item.name);
				continue;
			}
			destinations.add(destinationKey);
			try {
				await vscode.workspace.fs.stat(destination);
				conflicts.push(item.name);
			} catch {
				// destination is free
			}
		}
		if (conflicts.length > 0) {
			vscode.window.showErrorMessage(
				`Friendly File Explorer: Cannot move because these names already exist in "${target.name}": ${conflicts.join(", ")}`
			);
			return;
		}

		const errors: string[] = [];
		for (const item of items) {
			const destination = vscode.Uri.joinPath(target.uri, item.name);
			try {
				await vscode.workspace.fs.rename(item.uri, destination, { overwrite: false });
			} catch (error) {
				errors.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		reporter.sendTelemetryEvent("gallery.messageListener.moveItems", {}, {
			"itemCount": items.length,
			"folderCount": items.filter(item => item.kind === "folder").length,
			"imageCount": items.filter(item => item.kind === "image").length,
			"errorCount": errors.length,
		});
		await this.refresh(webview);
		if (errors.length > 0) {
			vscode.window.showErrorMessage(
				`Friendly File Explorer: Failed to move ${errors.length} item(s): ${errors.join("; ")}`
			);
		}
	}

	/**
	 * Keep the generation counters aligned after a failed scan so sorting and
	 * view switches still operate on the listing the webview is showing.
	 */
	private resyncAfterFailedScan(webview: vscode.Webview, generation: number) {
		if (this.disposed || generation !== this.contentGeneration) { return; }
		if (!this.contents) {
			this.contents = utils.createFolderStub(this.rootUri);
		}
		this.contentsGeneration = generation;
		this.postContent(webview);
	}

	/** Tell the webview to clear its loading state (used when a navigation target vanished). */
	private postError(webview: vscode.Webview) {
		if (this.disposed) { return; }
		webview.postMessage({
			command: "POST.gallery.responseError",
			generation: this.contentGeneration,
		});
	}

	private showError(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		vscode.window.showErrorMessage(`Friendly File Explorer: ${message}`);
	}

	private dispose() {
		this.disposed = true;
		this.changedUris.clear();
		this.knownMtimes.clear();
		this.clearScheduledRefresh();
		this.scanCancellation?.cancel();
		this.scanCancellation?.dispose();
		this.scanCancellation = undefined;
		this.watcher?.dispose();
		this.watcher = undefined;
		this.watcherDisposables.forEach(disposable => disposable.dispose());
		this.watcherDisposables = [];
		this.disposables.forEach(disposable => disposable.dispose());
		this.disposables = [];
	}
}
