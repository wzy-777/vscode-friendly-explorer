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

class GalleryWebview {
	private readonly customSorter = new CustomSorter();
	private contents!: TFolder;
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
	private contentGeneration = 0;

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
		return this.viewMode === "recursive"
			? this.recursiveGroups.flatMap(group => group.images)
			: this.contents.images;
	}

	private getActiveFolderCount() {
		return this.viewMode === "recursive"
			? this.recursiveGroups.length
			: this.contents.subfolders.length;
	}

	private findImageById(itemId: unknown) {
		return this.getActiveImages().find(image => image.id === itemId);
	}

	public async createPanel() {
		const startTime = Date.now();
		const folder = await utils.readFolder(this.rootUri);
		this.contents = this.sortFolder(folder);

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

		const imageSizeStat = utils.getImageSizeStat(this.contents.images);
		reporter.sendTelemetryEvent('gallery.createPanel', {}, {
			"duration": Date.now() - startTime,
			"folderCount": this.contents.subfolders.length,
			"imageCount": imageSizeStat.count,
			"imageSizeMean": imageSizeStat.mean,
			"imageSizeStd": imageSizeStat.std,
		});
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
				this.postContent(webview);
				break;
			}

			case "POST.gallery.requestContentDOMs":
				this.postContent(webview);
				this.sendContentTelemetry(telemetryPrefix);
				break;

			case "POST.gallery.setViewMode": {
				this.viewMode = message.viewMode === "list" ? "list"
					: message.viewMode === "recursive" ? "recursive" : "grid";
				reporter.sendTelemetryEvent(`${telemetryPrefix}.setViewMode`, {
					'viewMode': this.viewMode,
				});
				this.createFileWatcher();
				await this.refresh(webview);
				break;
			}

			case "POST.gallery.navigate": {
				const folderId = message.folderId;
				this.queueNavigation(webview, async () => {
					const folder = this.contents.subfolders.find(folder => folder.id === folderId)
						?? this.recursiveGroups.find(group => group.id === folderId);
					if (folder) { await this.navigateTo(folder.uri, webview, "into"); }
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

	private queueNavigation(webview: vscode.Webview, action: () => Promise<void>) {
		this.navigationQueue = this.navigationQueue
			.then(action)
			.catch(error => this.showError(error));
	}

	private sendContentTelemetry(telemetryPrefix: string) {
		const imageSizeStat = utils.getImageSizeStat(this.getActiveImages());
		reporter.sendTelemetryEvent(`${telemetryPrefix}.requestContentDOMs`, {}, {
			"folderCount": this.getActiveFolderCount(),
			"imageCount": imageSizeStat.count,
			"imageSizeMean": imageSizeStat.mean,
			"imageSizeStd": imageSizeStat.std,
		});
	}

	private postContent(webview: vscode.Webview) {
		if (this.viewMode === "recursive") {
			this.postRecursiveContent(webview);
			return;
		}

		const provider = new HTMLProvider(this.context, webview);
		const folders = Object.fromEntries(this.contents.subfolders.map(folder => [folder.id, {
			status: "",
			html: provider.folderItemHTML(folder, this.viewMode),
		}]));
		const images = Object.fromEntries(this.contents.images.map(image => [image.id, {
			status: image.status,
			html: provider.imageItemHTML(image, this.viewMode),
		}]));

		webview.postMessage({
			command: "POST.gallery.responseContentDOMs",
			content: JSON.stringify({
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

		for (const image of this.contents.images) { image.status = ""; }
	}

	private postRecursiveContent(webview: vscode.Webview) {
		const provider = new HTMLProvider(this.context, webview);
		const groups = Object.fromEntries(this.recursiveGroups.map(group => {
			const label = utils.getRelativeFolderLabel(this.rootUri, group.uri);
			return [group.id, {
				barHtml: provider.folderBarHTML(group, label),
				images: Object.fromEntries(group.images.map(image => [image.id, {
					status: image.status,
					html: provider.imageItemHTML(image, "grid"),
				}])),
			}];
		}));

		webview.postMessage({
			command: "POST.gallery.responseContentDOMs",
			content: JSON.stringify({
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

		for (const group of this.recursiveGroups) {
			for (const image of group.images) { image.status = ""; }
		}
	}

	private async refresh(webview: vscode.Webview) {
		if (this.disposed) { return; }
		if (this.refreshing) {
			this.refreshQueued = true;
			return;
		}
		this.refreshing = true;
		const rootUri = this.rootUri;
		const viewMode = this.viewMode;
		const generation = this.contentGeneration;
		const isStale = () => this.disposed
			|| viewMode !== this.viewMode
			|| generation !== this.contentGeneration
			|| rootUri.toString() !== this.rootUri.toString();
		try {
			if (viewMode === "recursive") {
				const groups = await utils.readRecursiveGroups(rootUri);
				if (isStale()) { return; }

				const previous = new Map<string, TImage>();
				for (const group of this.recursiveGroups) {
					for (const image of group.images) { previous.set(image.id, image); }
				}
				for (const group of groups) {
					for (const image of group.images) {
						const old = previous.get(image.id);
						if (old && old.mtime !== image.mtime) { image.status = "refresh"; }
					}
				}
				this.recursiveGroups = this.customSorter.sortRecursive(groups);
				this.postContent(webview);
			} else {
				const folder = await utils.readFolder(rootUri);
				if (isStale()) { return; }

				const previous = new Map(this.contents.images.map(image => [image.id, image]));
				for (const image of folder.images) {
					const old = previous.get(image.id);
					if (old && old.mtime !== image.mtime) { image.status = "refresh"; }
				}
				this.contents = this.sortFolder(folder);
				this.postContent(webview);
			}
		} catch (error) {
			this.showError(error);
		} finally {
			this.refreshing = false;
			if (this.refreshQueued && !this.disposed) {
				this.refreshQueued = false;
				void this.refresh(webview);
			}
		}
	}

	private async navigateTo(uri: vscode.Uri, webview: vscode.Webview, direction: "into" | "up") {
		let folder: TFolder;
		let groups: TImageGroup[] | undefined;
		try {
			folder = await utils.readFolder(uri);
			if (this.viewMode === "recursive") {
				groups = await utils.readRecursiveGroups(uri);
			}
		} catch (error) {
			this.showError(error);
			return;
		}
		if (this.disposed) { return; }

		// the view mode may have changed while scanning
		if (this.viewMode === "recursive" && !groups) {
			try {
				groups = await utils.readRecursiveGroups(uri);
			} catch (error) {
				this.showError(error);
				return;
			}
			if (this.disposed) { return; }
		}

		this.contentGeneration++;
		this.rootUri = uri;
		this.contents = this.sortFolder(folder);
		if (groups) { this.recursiveGroups = this.customSorter.sortRecursive(groups); }
		this.panel.title = this.title();
		this.postContent(webview);
		this.createFileWatcher();
		reporter.sendTelemetryEvent("gallery.messageListener.navigate", { "direction": direction });
	}

	private scheduleRefresh() {
		if (this.disposed) { return; }
		if (this.refreshTimer) { clearTimeout(this.refreshTimer); }
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.refresh(this.panel.webview);
		}, 250);
	}

	private createFileWatcher() {
		this.watcher?.dispose();
		this.watcherDisposables.forEach(disposable => disposable.dispose());
		this.watcherDisposables = [];

		const pattern = this.viewMode === "recursive" ? utils.getImageGlob() : '*';
		this.watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(this.rootUri, pattern)
		);
		const onChange = (changeType: "create" | "delete" | "change") => {
			reporter.sendTelemetryEvent("gallery.createFileWatcher.change", {
				"changeType": changeType,
			}, {
				"folderCount": this.getActiveFolderCount(),
				"imageCount": this.getActiveImages().length,
			});
			this.scheduleRefresh();
		};
		this.watcher.onDidCreate(() => onChange("create"), undefined, this.watcherDisposables);
		this.watcher.onDidDelete(() => onChange("delete"), undefined, this.watcherDisposables);
		this.watcher.onDidChange(() => onChange("change"), undefined, this.watcherDisposables);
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
		if (this.viewMode !== "recursive") {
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

		const enableTrash = vscode.workspace.getConfiguration('files').get<boolean>('enableTrash', true);
		const useTrash = enableTrash && items.every(item => item.uri.scheme === "file");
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
			: this.contents.subfolders.find(folder => folder.id === targetFolderId);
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

	private showError(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		vscode.window.showErrorMessage(`Friendly File Explorer: ${message}`);
	}

	private dispose() {
		this.disposed = true;
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		this.watcher?.dispose();
		this.watcher = undefined;
		this.watcherDisposables.forEach(disposable => disposable.dispose());
		this.watcherDisposables = [];
		this.disposables.forEach(disposable => disposable.dispose());
		this.disposables = [];
	}
}
