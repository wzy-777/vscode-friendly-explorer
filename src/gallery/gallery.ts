import path from 'path';
import * as vscode from 'vscode';
import * as utils from '../utils';
import { TImage, TImageGroup, TFolder, TSortValue, TSubfolder, TViewMode } from 'custom_typings';
import CustomSorter from './sorter';
import HTMLProvider from '../html_provider';
import { reporter } from '../telemetry';
import { t } from '../i18n';
import {
	canUseFastFileOperations,
	fastCaseRename,
	fastCopyFile,
	fastCountEntries,
	fastRealpath,
	fastRename,
	fastStat,
} from '../node_fs';
import { prepareLinkedViewer, revealLinkedViewer, showLinkedImage } from '../viewer/viewer';
import {
	canGenerateThumbnail,
	clampThumbnailConcurrency,
	DEFAULT_GRID_THUMBNAIL_PX,
	DEFAULT_LIST_THUMBNAIL_PX,
	DEFAULT_THUMBNAIL_CONCURRENCY,
	resolveThumbnailSize,
	ThumbnailStore,
	TThumbnailBucket,
} from './thumbnails';
import {
	clipboardConsumedByPaste,
	clipboardMatches,
	clipboardStateMessage,
	GalleryClipboard,
	TClipboardState,
} from './clipboard';

export let disposable: vscode.Disposable;

/** Shared by every gallery panel; lives for the extension session. */
let thumbnailStore: ThumbnailStore | undefined;
/** Open panels, so a cache-wide thumbnail reset can refresh all of them. */
const livePanels = new Set<GalleryWebview>();
/** One regeneration at a time; concurrent requests share it. */
let thumbnailRegeneration: Promise<void> | undefined;
/** Shared by every gallery panel when `fexp.clipboard.shareAcrossTabs` is on. */
const panelClipboard = new GalleryClipboard<GalleryWebview>(true);

function readThumbnailConfig() {
	const config = vscode.workspace.getConfiguration('fexp');
	return {
		enabled: config.get<boolean>('thumbnails.enabled', true),
		maxCacheMB: config.get<number>('thumbnails.maxCacheMB', 200),
		maxAgeDays: config.get<number>('thumbnails.maxAgeDays', 30),
		concurrency: clampThumbnailConcurrency(
			config.get<number>('thumbnails.concurrency', DEFAULT_THUMBNAIL_CONCURRENCY),
		),
		gridPx: resolveThumbnailSize(
			'grid',
			config.get<number>('thumbnails.gridPx', DEFAULT_GRID_THUMBNAIL_PX),
		),
		listPx: resolveThumbnailSize(
			'list',
			config.get<number>('thumbnails.listPx', DEFAULT_LIST_THUMBNAIL_PX),
		),
	};
}

function readImagePrefetchPx() {
	const value = vscode.workspace.getConfiguration('fexp')
		.get<number>('imagePrefetchPx', 100);
	if (!Number.isFinite(value)) { return 100; }
	return Math.max(0, Math.min(800, value));
}

/** Whether Recursive view also lists folders that contain no files directly. */
function readRecursiveShowEmptyFolders() {
	return vscode.workspace.getConfiguration('fexp')
		.get<boolean>('recursive.showEmptyFolders', false);
}

/** Whether Cut/Copy in one gallery tab can be pasted in another tab. */
function readShareClipboardAcrossTabs() {
	return vscode.workspace.getConfiguration('fexp')
		.get<boolean>('clipboard.shareAcrossTabs', true);
}

export function activate(context: vscode.ExtensionContext) {
	const thumbnailConfig = readThumbnailConfig();
	thumbnailStore = new ThumbnailStore(context, thumbnailConfig.concurrency, {
		gridPx: thumbnailConfig.gridPx,
		listPx: thumbnailConfig.listPx,
	});
	panelClipboard.setShared(readShareClipboardAcrossTabs());
	const clipboardConfig = vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('fexp.clipboard.shareAcrossTabs')) {
			panelClipboard.setShared(readShareClipboardAcrossTabs());
		}
	});
	const thumbnailConfigListener = vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration('fexp.thumbnails.concurrency')) {
			thumbnailStore?.setConcurrency(readThumbnailConfig().concurrency);
		}
		if (event.affectsConfiguration('fexp.thumbnails.gridPx')
			|| event.affectsConfiguration('fexp.thumbnails.listPx')) {
			const config = readThumbnailConfig();
			thumbnailStore?.setSizes({ gridPx: config.gridPx, listPx: config.listPx });
		}
	});
	if (thumbnailConfig.enabled) {
		// Fire-and-forget: never delay activation or a panel on disk cleanup.
		setTimeout(() => {
			void thumbnailStore?.cleanup(
				thumbnailConfig.maxCacheMB * 1024 * 1024,
				thumbnailConfig.maxAgeDays,
			).catch(() => undefined);
		}, 5000);
	}
	const command = vscode.commands.registerCommand('fexp.openGallery',
		async (galleryFolder?: vscode.Uri) => {
			const resolved = await resolveRootFolder(galleryFolder);
			if (!resolved.root) {
				if (!resolved.canceled) {
					vscode.window.showErrorMessage(t('gallery.error.workingFolderNotFound'));
				}
				return;
			}

			const root = resolved.root;
			const gallery = new GalleryWebview(context, root);
			try {
				await gallery.createPanel();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				vscode.window.showErrorMessage(t('gallery.error.failedToOpen', utils.getUriName(root), message));
			}
		});
	const clearThumbnails = vscode.commands.registerCommand(
		'fexp.clearThumbnailCache',
		async () => {
			await thumbnailStore?.clear();
			vscode.window.showInformationMessage(t('gallery.thumbnails.cleared'));
		},
	);
	disposable = vscode.Disposable.from(
		command,
		clearThumbnails,
		clipboardConfig,
		thumbnailConfigListener,
	);
	context.subscriptions.push(disposable);
	reporter.sendTelemetryEvent('gallery.activate');
}

export function deactivate() {
	thumbnailStore = undefined;
	livePanels.clear();
	thumbnailRegeneration = undefined;
	panelClipboard.reset();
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
		placeHolder: t('gallery.workspaceFolderPick.placeholder'),
	});
	return { root: picked?.uri, canceled: !picked };
}

type TItem = {
	id: string,
	kind: "folder" | "image" | "file",
	name: string,
	uri: vscode.Uri,
};

/** An entry remembered by Cut/Copy; URIs survive navigation, ids do not. */
type TClipboardItem = TItem;

/** Actions attached to rows of the Move to Folder folder browser. */
type TMovePickAction = "select" | "navigate" | "input";
type TMovePickItem = vscode.QuickPickItem & {
	action?: TMovePickAction,
	uri?: vscode.Uri,
};

function itemKindLabel(kind: TItem["kind"]) {
	return kind === "folder" ? t('itemKind.folder')
		: kind === "image" ? t('itemKind.image') : t('itemKind.file');
}

/** Count images and non-image files in a listing (telemetry uses them separately). */
function countFiles(files: readonly TImage[]) {
	const imageCount = files.filter(file => file.isImage).length;
	return { imageCount, fileCount: files.length - imageCount };
}

type TWatcherChangeType = "create" | "delete" | "change";

/** How many stat requests are in flight at once. Keeps the file-service RPC channel responsive. */
const STAT_CONCURRENCY = 32;
/** How many stat results are grouped into one metadata message to the webview. */
const STAT_BATCH_SIZE = 200;
/** Visible items are statted in small groups so the viewport fills first. */
const VISIBLE_STAT_CONCURRENCY = 16;
const VISIBLE_STAT_BATCH_SIZE = 64;
/** Upper bound on item HTML generated for one request (webview windows are much smaller). */
const ITEM_PAGE_LIMIT = 1000;
/** Default delete/rename/copy parallelism; `fexp.fileOperationConcurrency` overrides it. */
const FILE_OPERATION_CONCURRENCY = 16;
const FILE_OPERATION_CONCURRENCY_MAX = 32;
/** The OS Trash and non-local file systems can react badly to high parallelism. */
const FILE_OPERATION_CONCURRENCY_SAFE = 8;
/** Below this many items a name snapshot costs more than the stat calls it replaces. */
const NAME_SNAPSHOT_MIN_ITEMS = 64;
/** How long watcher events caused by our own delete/rename are ignored (ms). */
const EXPECTED_WATCHER_EVENT_TTL = 5000;
/** Delay before confirming a clipboard source was really deleted (ms; absorbs atomic saves). */
const CLIPBOARD_PRUNE_DELAY_MS = 500;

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
	private contentPosted = false;
	/** Incremented for every view message (sort, search, refresh); stale page responses are dropped. */
	private viewRevision = 0;
	private searchQuery = "";
	/** Set when a scan proves the current root folder no longer exists. */
	private rootMissing = false;
	/** Visible items of the current view, rebuilt whenever the view is posted. */
	private itemById = new Map<string, TImage | TSubfolder>();
	private groupById = new Map<string, {
		group: TImageGroup,
		label: string,
		images: TImage[],
	}>();
	private visibleFolderIds: string[] = [];
	private visibleImageIds: string[] = [];
	private visibleGroups: Array<{
		id: string,
		label: string,
		imageIds: string[],
		path: string,
	}> = [];
	private viewCounts = { folders: 0, files: 0, totalFolders: 0, totalFiles: 0 };
	/** Items whose metadata is already being fetched, tagged with their generation. */
	private pendingStatIds = new Map<string, number>();
	/**
	 * Direct-child counts for folder hover cards, cached per generation. These
	 * are read lazily on hover, never as part of scrolling or stat batches.
	 */
	private folderCounts = new Map<string, { generation: number, folders: number, files: number }>();
	/** In-flight hover-count reads, keyed by `${generation}:${id}`. */
	private pendingFolderCounts = new Set<string>();
	/** Tracks the one full-stat pass allowed per generation (used only by size/date sorting). */
	private statsRun: { generation: number, done: boolean } | undefined;
	private statsChangedUris = new Set<string>();
	/**
	 * Every watcher-reported URI (create/delete/change) since the last scan.
	 * Metadata reuse must skip these: a create event can replace a file in
	 * place (atomic save), so it is not safe evidence that a file is unchanged.
	 */
	private dirtyWatcherUris = new Set<string>();
	/** Guards the async fast-path probe so one full-stat pass starts per generation. */
	private statsProbe: { generation: number } | undefined;
	/** Cached active counts for watcher telemetry; invalidated by contentsGeneration. */
	private activeCountsCache: { generation: number, folders: number, imageCount: number, fileCount: number } | undefined;
	/** Cached fast-path probe. Only successful probes are kept; failures are retried. */
	private fastOperationsProbe: { key: string, usable: boolean } | undefined;
	private htmlProvider: HTMLProvider | undefined;
	/** Directories the webview may load resources from; grows when navigating outside them. */
	private resourceRoots: vscode.Uri[] = [];
	/**
	 * Roots that must never be pruned by navigation (extension assets and the
	 * thumbnail cache). Kept separate from resourceRoots because
	 * ensureResourceRoot() drops roots covered by a new anchor.
	 */
	private fixedResourceRoots: vscode.Uri[] = [];
	/** Whether generated thumbnails are available for this panel/session. */
	private thumbnailsEnabled = false;
	/** How far outside the viewport images start loading/requesting (CSS px). */
	private imagePrefetchPx = 100;
	/** Watcher events we caused ourselves (delete/move); they must not trigger a rescan. */
	private expectedWatcherUris = new Map<string, {
		expires: number,
		changeTypes: Set<TWatcherChangeType>,
	}>();
	private expectedWatcherFolders = new Map<string, {
		uri: vscode.Uri,
		expires: number,
		changeTypes: Set<TWatcherChangeType>,
		/** Whether descendant events belong to the same operation (folder delete/move source). */
		matchDescendants: boolean,
	}>();
	private lastExpectedWatcherPrune = 0;
	/** Debounced re-checks of clipboard entries whose paths a watcher reported deleted. */
	private clipboardPruneTimer: ReturnType<typeof setTimeout> | undefined;
	/** A delete arrived during a paste; restart the debounce when it ends. */
	private clipboardPruneRestartPending = false;
	private pendingClipboardDeleteUris = new Map<string, vscode.Uri>();
	/** files.exclude + search.exclude patterns used by the recursive scan; watcher events under them are ignored. */
	private scanExcludePatterns: string[] = [];
	/** Cached for the watcher's lifetime; rebuilt by createFileWatcher(). */
	private watcherExcludeWindows = process.platform === 'win32';
	private watcherExcludeRootPath = '';
	/** Latest single image selection, replayed when a viewer finishes linking. */
	private lastSelectedImage: { uri: vscode.Uri, name: string } | undefined;

	/** Viewer follow hook: see LinkedViewerOwner in viewer.ts. */
	public getLinkedImage() {
		return this.lastSelectedImage;
	}

	constructor(
		private readonly context: vscode.ExtensionContext,
		private rootUri: vscode.Uri,
	) { }

	private title() {
		return t('gallery.panel.title', utils.getUriName(this.rootUri));
	}

	/**
	 * Up navigation is available whenever a parent exists. Navigating outside
	 * the initial localResourceRoots extends them (see ensureResourceRoot), so
	 * Up is no longer tied to the workspace folder.
	 */
	private canNavigateUp() {
		return utils.getParentUri(this.rootUri) !== undefined;
	}

	/**
	 * Allow the webview to load resources from `uri` and its descendants.
	 *
	 * Use the drive/share/scheme anchor instead of the exact folder: changing
	 * `webview.options` at runtime makes VS Code rebuild the webview document
	 * (WebviewElement.contentOptions -> doUpdateContent), so pre-covering the
	 * whole navigable tree means Up/path navigation normally never reaches the
	 * assignment below.
	 */
	private ensureResourceRoot(uri: vscode.Uri) {
		const anchor = utils.getResourceAnchor(uri);
		if (this.resourceRoots.some(root => utils.isEqualOrParentUri(anchor, root))) { return; }
		// Drop roots the new anchor already covers so the list does not grow.
		// fixedResourceRoots stay out of this array: the cache must survive
		// cross-drive navigation even though it sits under the drive anchor.
		this.resourceRoots = this.resourceRoots.filter(root => !utils.isEqualOrParentUri(root, anchor));
		this.resourceRoots.push(anchor);
		if (!this.panel) { return; }
		this.panel.webview.options = {
			...this.panel.webview.options,
			localResourceRoots: [...this.fixedResourceRoots, ...this.resourceRoots],
		};
	}

	/** Add a resource root (using its broadest anchor) to `roots`. */
	private static addResourceRoot(roots: vscode.Uri[], uri: vscode.Uri) {
		const anchor = utils.getResourceAnchor(uri);
		if (roots.some(root => utils.isEqualOrParentUri(anchor, root))) { return; }
		for (let index = roots.length - 1; index >= 0; index--) {
			if (utils.isEqualOrParentUri(roots[index], anchor)) { roots.splice(index, 1); }
		}
		roots.push(anchor);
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

	/** Counts for telemetry. Cached until the committed listing changes. */
	private getActiveCounts() {
		const generation = this.contentsGeneration;
		if (this.activeCountsCache?.generation === generation) { return this.activeCountsCache; }
		const counts = countFiles(this.getActiveImages());
		const cached = {
			generation,
			folders: this.getActiveFolderCount(),
			imageCount: counts.imageCount,
			fileCount: counts.fileCount,
		};
		this.activeCountsCache = cached;
		return cached;
	}

	/**
	 * Probe whether Node fs can be used on this host. The answer is an
	 * environment property (local window or remote extension host), so a
	 * successful probe is reused for the panel's lifetime; a failed probe is
	 * retried later instead of pinning the slow path forever.
	 */
	private async canUseFastOperations(uri: vscode.Uri) {
		if (uri.scheme !== 'file') { return false; }
		const key = `${uri.scheme}|${uri.authority}`;
		if (this.fastOperationsProbe?.key === key) { return this.fastOperationsProbe.usable; }
		const usable = await canUseFastFileOperations(uri);
		if (usable) { this.fastOperationsProbe = { key, usable: true }; }
		return usable;
	}

	/** Snapshot loaded file metadata so a refresh can reuse it for unchanged files. */
	private snapshotFileStats() {
		const stats = new Map<string, { uri: string, size: number, mtime: number, ctime: number }>();
		for (const image of this.getActiveImages()) {
			if (image.statsLoaded) {
				stats.set(image.id, {
					uri: image.uri.toString(),
					size: image.size,
					mtime: image.mtime,
					ctime: image.ctime,
				});
			}
		}
		return stats;
	}

	/** Windows file paths are case-insensitive; watcher URIs may differ in case. */
	private static watcherUriKey(value: string | vscode.Uri) {
		const text = typeof value === 'string' ? value : value.toString();
		return typeof process !== 'undefined' && process.platform === 'win32'
			? text.toLowerCase()
			: text;
	}

	/**
	 * Reuse metadata for files whose id/URI survived the scan. A file whose URI
	 * changed (rename/move) has a new id and is not matched. Files the watcher
	 * reported in any way (create/delete/change) are deliberately not reused.
	 */
	private restoreFileStats(
		images: TImage[],
		previous: Map<string, { uri: string, size: number, mtime: number, ctime: number }>,
		changedUris: Set<string>,
		dirtyUris: Set<string>,
	) {
		for (const image of images) {
			const old = previous.get(image.id);
			if (!old || old.uri !== image.uri.toString() || changedUris.has(old.uri)) { continue; }
			if (dirtyUris.has(GalleryWebview.watcherUriKey(old.uri))) { continue; }
			image.size = old.size;
			image.mtime = old.mtime;
			image.ctime = old.ctime;
			image.statsLoaded = true;
		}
	}

	private findImageById(itemId: unknown) {
		return this.getActiveImages().find(image => image.id === itemId);
	}

	private getProvider(webview: vscode.Webview) {
		if (!this.htmlProvider) {
			this.htmlProvider = new HTMLProvider(this.context, webview);
		}
		this.htmlProvider.thumbnailsEnabled = this.thumbnailsEnabled;
		return this.htmlProvider;
	}

	public async createPanel() {
		const startTime = Date.now();

		vscode.commands.executeCommand('setContext', 'ext.viewType', 'fexp.gallery');
		const thumbnailConfig = readThumbnailConfig();
		this.thumbnailsEnabled = thumbnailConfig.enabled && !!thumbnailStore;
		thumbnailStore?.setSizes({ gridPx: thumbnailConfig.gridPx, listPx: thumbnailConfig.listPx });
		this.imagePrefetchPx = readImagePrefetchPx();
		this.fixedResourceRoots = [this.context.extensionUri];
		if (thumbnailStore) { this.fixedResourceRoots.push(thumbnailStore.rootUri); }
		// Navigable anchors live in their own array so ensureResourceRoot() can
		// prune them without dropping the thumbnail cache.
		const navigableRoots: vscode.Uri[] = [];
		GalleryWebview.addResourceRoot(navigableRoots, this.rootUri);
		for (const workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
			GalleryWebview.addResourceRoot(navigableRoots, workspaceFolder.uri);
		}
		this.resourceRoots = navigableRoots;
		const localResourceRoots = [...this.fixedResourceRoots, ...navigableRoots];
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
		livePanels.add(this);
		panelClipboard.attach(this, () => this.syncClipboardState());
		const offPasteState = panelClipboard.addPasteStateListener(busy => {
			if (this.disposed) { return; }
			if (!busy) { this.rearmClipboardPrune(); }
			this.postPasteState(this.panel.webview, busy);
		});
		this.disposables.push(new vscode.Disposable(offPasteState));
		vscode.workspace.onDidChangeConfiguration(event => {
			let changed = false;
			if (event.affectsConfiguration('fexp.thumbnails.enabled')) {
				this.thumbnailsEnabled = readThumbnailConfig().enabled && !!thumbnailStore;
				if (this.htmlProvider) {
					this.htmlProvider.thumbnailsEnabled = this.thumbnailsEnabled;
				}
				changed = true;
			}
			if (event.affectsConfiguration('fexp.thumbnails.gridPx')
				|| event.affectsConfiguration('fexp.thumbnails.listPx')) {
				const config = readThumbnailConfig();
				thumbnailStore?.setSizes({ gridPx: config.gridPx, listPx: config.listPx });
				changed = true;
			}
			if (event.affectsConfiguration('fexp.imagePrefetchPx')) {
				this.imagePrefetchPx = readImagePrefetchPx();
				changed = true;
			}
			if (event.affectsConfiguration('fexp.recursive.showEmptyFolders')
				&& this.viewMode === 'recursive') {
				changed = true;
			}
			if (event.affectsConfiguration('fexp.thumbnails.maxCacheMB')
				|| event.affectsConfiguration('fexp.thumbnails.maxAgeDays')) {
				const config = readThumbnailConfig();
				void thumbnailStore?.cleanup(
					config.maxCacheMB * 1024 * 1024,
					config.maxAgeDays,
				).catch(() => undefined);
			}
			// Re-scan so the webview clears its HTML cache and re-renders with
			// the new thumbnail/original markup and prefetch distance.
			if (changed && this.panel) { void this.refresh(this.panel.webview); }
		}, undefined, this.disposables);
		this.createFileWatcher();

		// Do not block the panel on a full scan: show the loading state and
		// start listing immediately. The webview asks for content when ready.
		this.contentsReady = this.loadInitialContents(startTime);
	}

	/**
	 * Fast first phase: one readDirectory call, no per-entry stat. Metadata is
	 * streamed later by statVisibleItems() (and startStatsAll() for size/date
	 * sorting).
	 */
	private async loadInitialContents(startTime: number) {
		const generation = ++this.contentGeneration;
		try {
			const folder = await utils.readFolder(this.rootUri);
			if (this.disposed || generation !== this.contentGeneration) { return; }

			this.contents = this.sortFolder(folder);
			this.contentsGeneration = generation;
			this.rootMissing = false;
			this.statsChangedUris = new Set();
			this.pendingStatIds.clear();
			this.clearFolderCounts();

			// Size statistics are reported by gallery.statsLoaded once the
			// background stat pass finishes; they are unknown here by design.
			const counts = countFiles(this.contents.images);
			reporter.sendTelemetryEvent('gallery.createPanel', {}, {
				"duration": Date.now() - startTime,
				"folderCount": this.contents.subfolders.length,
				"imageCount": counts.imageCount,
				"fileCount": counts.fileCount,
			});
		} catch (error) {
			// Keep the panel usable instead of leaving it stuck on "Loading…".
			if (!this.disposed && generation === this.contentGeneration) {
				this.contents = utils.createFolderStub(this.rootUri);
				this.contentsGeneration = generation;
				this.rootMissing = GalleryWebview.isFileNotFound(error);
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
				if (image.isImage) {
					this.lastSelectedImage = { uri: image.uri, name: image.name };
				}
				// If selection following already swapped the linked viewer to
				// this image, reveal that tab instead of opening a duplicate.
				if (!image.isImage || !revealLinkedViewer(image.uri, this)) {
					if (image.isImage) {
						// The viewer that this open creates follows the gallery's
						// selection (see showLinkedImage / selectionChanged below).
						prepareLinkedViewer(image.uri, this.rootUri, image.name, this);
					}
					void vscode.commands.executeCommand(
						'vscode.open',
						image.uri,
						{
							// Keep keyboard focus in the gallery for images: arrow keys
							// must keep moving the selection (and the linked viewer)
							// after the image opens in the second column. Other files
							// open like before, with focus in their editor.
							preserveFocus: image.isImage,
							preview,
							viewColumn: vscode.ViewColumn.Two,
						},
					);
				}
				reporter.sendTelemetryEvent(`${telemetryPrefix}.openImageViewer`, {
					'preview': preview.toString(),
				});
				break;
			}

			case "POST.gallery.selectionChanged": {
				// Keep an already-open linked viewer on the selected image.
				// Folders, non-image files and multi-selections leave it alone.
				// This runs on every arrow key, so resolve against the view's
				// id map instead of scanning all images.
				if (typeof message.itemId !== "string") { break; }
				const item = this.itemById.get(message.itemId);
				if (item && "isImage" in item && item.isImage) {
					this.lastSelectedImage = { uri: item.uri, name: item.name };
					showLinkedImage(item.uri, item.name, this);
				}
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
				// The webview keeps an id-only model and renders a window of it;
				// sorting only changes the model, never a full DOM reorder.
				// If a rescan is in flight, postView() returns false: the new
				// listing will be sorted by the sorter settings we just updated,
				// and its own commit starts the stat pass. Starting one now would
				// stat the stale contents and block the new generation forever.
				if (this.postView(webview)) {
					this.startStatsIfNeeded(webview, this.contentGeneration);
				}
				break;
			}

			case "POST.gallery.requestView": {
				if (this.disposed) { return; }
				// Send immediately (before a possibly slow scan) so a reloaded
				// webview recovers the cut state even if content is still loading.
				this.postClipboardState(webview);
				this.postPasteState(webview);
				await this.contentsReady;
				if (this.disposed) { return; }
				if (!this.postView(webview)) { return; }
				this.startStatsIfNeeded(webview, this.contentGeneration);
				this.sendContentTelemetry(telemetryPrefix);
				break;
			}

			case "POST.gallery.requestItems": {
				await this.contentsReady;
				if (this.disposed) { return; }
				this.postItems(webview, message);
				break;
			}

			case "POST.gallery.requestFolderCounts": {
				await this.contentsReady;
				if (this.disposed) { return; }
				const id = typeof message.id === "string" ? message.id : "";
				// Grid/list subfolders live in itemById; recursive folder bars are
				// only reachable through groupById.
				const item = this.itemById.get(id);
				const uri = item && !("isImage" in item)
					? item.uri
					: this.groupById.get(id)?.group.uri;
				if (!uri) {
					webview.postMessage({
						command: "POST.gallery.responseFolderCounts",
						generation: this.contentGeneration,
						id,
						error: true,
					});
					return;
				}
				void this.postFolderCounts(webview, id, uri);
				break;
			}

			case "POST.gallery.requestThumbnails": {
				await this.contentsReady;
				if (this.disposed || !this.thumbnailsEnabled || !thumbnailStore) { return; }
				const bucket: TThumbnailBucket = message.bucket === "list" ? "list" : "grid";
				const ids = Array.isArray(message.ids)
					? message.ids
						.filter((id: unknown): id is string => typeof id === "string")
						.slice(0, 1000)
					: [];
				void this.serveThumbnails(webview, bucket, ids);
				break;
			}

			case "POST.gallery.setSearch": {
				const query = typeof message.query === "string" ? message.query : "";
				if (query === this.searchQuery) { break; }
				this.searchQuery = query;
				reporter.sendTelemetryEvent(`${telemetryPrefix}.search`, {
					'hasQuery': (query.length > 0).toString(),
				});
				await this.contentsReady;
				if (this.disposed) { return; }
				this.postView(webview);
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
					// requestView will render in the new mode.
					if (this.contentPosted) { this.postView(webview); }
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

			case "POST.gallery.navigateToPath": {
				const input = typeof message.path === "string" ? message.path : "";
				const requestId = typeof message.requestId === "number" ? message.requestId : undefined;
				this.queueNavigation(webview, async () => {
					if (this.disposed) { return; }
					try {
						// Resolve inside the queue so a relative path follows a
						// preceding navigation rather than the old root.
						const target = utils.resolveFolderPath(this.rootUri, input);
						if (!target) {
							vscode.window.showErrorMessage(t('gallery.error.invalidFolderPath', input.trim()));
							this.postError(webview, requestId);
							return;
						}
						let isDirectory = false;
						try {
							const stat = await vscode.workspace.fs.stat(target);
							isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
						} catch {
							vscode.window.showErrorMessage(t('gallery.error.folderNotFound', input.trim()));
							this.postError(webview, requestId);
							return;
						}
						if (!isDirectory) {
							vscode.window.showErrorMessage(t('gallery.error.notAFolder', input.trim()));
							this.postError(webview, requestId);
							return;
						}
						await this.navigateTo(target, webview, "path", requestId);
					} catch (error) {
						// Never leave the path box pending if something unexpected
						// throws before navigateTo can settle the request.
						this.finishPathRequest(webview, requestId);
						throw error;
					}
				});
				break;
			}

			case "POST.gallery.createFolder":
				await this.createFolder(message.parentFolderId, webview);
				break;

			case "POST.gallery.renameItem":
				await this.renameItem(message.itemId, webview);
				break;

			case "POST.gallery.cutItems":
				this.setClipboard(Array.isArray(message.ids) ? message.ids : [], true, webview);
				break;

			case "POST.gallery.copyItems":
				this.setClipboard(Array.isArray(message.ids) ? message.ids : [], false, webview);
				break;

			case "POST.gallery.pasteItems": {
				// A paste with no explicit folder target (keyboard, or a menu
				// opened on empty space) waits for an in-flight navigation to
				// commit before using rootUri; otherwise it lands in the folder
				// the user just left. A menu with an explicit folder target
				// must not wait: after the navigation commits that id no longer
				// resolves against the new listing.
				const clipboard = panelClipboard.get(this);
				if (message.settleNavigation === true) {
					await this.navigationQueue;
					if (this.disposed) { return; }
				}
				try {
					// Apply the clipboard captured when Paste was pressed, not
					// one a Cut/Copy during the wait may have replaced it with.
					await this.pasteClipboard(message.targetFolderId, webview, clipboard);
				} finally {
					// Clear the webview's keyboard-paste busy state even when
					// the paste was rejected or aborted.
					if (!this.disposed) {
						webview.postMessage({ command: "POST.gallery.pasteDone" });
					}
				}
				break;
			}

			case "POST.gallery.revealItem":
				await this.revealItem(message.itemId, webview);
				break;

			case "POST.gallery.copyPaths":
				await this.copyPaths(
					Array.isArray(message.ids) ? message.ids : [],
					message.relative === true,
				);
				break;

			case "POST.gallery.refresh":
				reporter.sendTelemetryEvent(`${telemetryPrefix}.refresh`);
				// Let an in-flight user navigation finish first instead of
				// cancelling it with a full rescan of the previous folder.
				await this.navigationQueue;
				if (this.disposed) { return; }
				await this.refresh(webview);
				break;

			case "POST.gallery.regenerateThumbnails": {
				reporter.sendTelemetryEvent(`${telemetryPrefix}.regenerateThumbnails`);
				// Let an in-flight navigation commit before clearing the cache.
				await this.navigationQueue;
				if (this.disposed) { return; }
				try {
					let task = thumbnailRegeneration;
					if (!task) {
						task = (async () => {
							try {
								await thumbnailStore?.clear();
								// The cache is shared; every open gallery drops its
								// cached thumbnail URLs and regenerates what it shows.
								// Even if the requesting panel was closed during clear(),
								// the remaining panels still get refreshed.
								const refreshes: Array<Promise<boolean>> = [];
								for (const panel of [...livePanels]) {
									if (panel.disposed) { continue; }
									refreshes.push(panel.refresh(panel.panel.webview));
								}
								await Promise.all(refreshes);
							} finally {
								thumbnailRegeneration = undefined;
							}
						})();
						thumbnailRegeneration = task;
					}
					await task.catch(() => undefined);
				} finally {
					if (!this.disposed) {
						webview.postMessage({ command: "POST.gallery.regenerateDone" });
					}
				}
				break;
			}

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

			case "POST.gallery.moveToFolder":
				await this.moveToFolder(
					Array.isArray(message.ids) ? message.ids : [],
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
		const counts = this.getActiveCounts();
		// Size statistics are reported by gallery.statsLoaded once the stat
		// pass finishes; they are unknown at first-content time.
		reporter.sendTelemetryEvent(`${telemetryPrefix}.requestContentDOMs`, {}, {
			"folderCount": counts.folders,
			"imageCount": counts.imageCount,
			"fileCount": counts.fileCount,
		});
	}

	/**
	 * Post the lightweight view model: ids only, plus counts and the current
	 * search query. The webview renders a window of it and requests item HTML
	 * on demand, so neither side ever builds markup for the whole listing.
	 */
	private postView(webview: vscode.Webview, pathRequestId?: number) {
		if (this.disposed || !this.contents) { return false; }
		if (this.contentsGeneration !== this.contentGeneration) { return false; }
		this.rebuildView();
		const revision = ++this.viewRevision;
		webview.postMessage({
			command: "POST.gallery.responseView",
			content: JSON.stringify({
				generation: this.contentGeneration,
				revision,
				root: {
					name: this.contents.name,
					path: this.contents.path,
					displayPath: utils.getDisplayPath(this.rootUri),
					canGoUp: this.canNavigateUp(),
				},
				missing: this.rootMissing,
				viewMode: this.viewMode,
				sort: {
					valueName: this.customSorter.valueName,
					ascending: this.customSorter.ascending,
				},
				query: this.searchQuery,
				pathRequestId,
				thumbnails: {
					enabled: this.thumbnailsEnabled,
				},
				imagePrefetchPx: this.imagePrefetchPx,
				folders: this.visibleFolderIds,
				images: this.visibleImageIds,
				groups: this.visibleGroups,
				counts: this.viewCounts,
			}),
		});
		this.contentPosted = true;
		return true;
	}

	/**
	 * Rebuild the visible id lists for the current mode and search query.
	 * Item objects are only kept for visible entries; page requests resolve
	 * ids against these maps.
	 */
	private rebuildView() {
		this.itemById.clear();
		this.groupById.clear();
		this.visibleFolderIds = [];
		this.visibleImageIds = [];
		this.visibleGroups = [];
		const query = this.searchQuery.trim().toLowerCase();
		const matches = (name: string) => query.length === 0 || name.toLowerCase().includes(query);

		if (this.viewMode === "recursive") {
			let visibleFiles = 0;
			let totalFiles = 0;
			for (const group of this.recursiveGroups) {
				const label = utils.getRelativeFolderLabel(this.rootUri, group.uri);
				totalFiles += group.images.length;
				// A group whose label/path matches keeps all its files; otherwise
				// only the files whose own name matches remain.
				const labelMatches = matches(label) || matches(group.name);
				const images = query.length === 0 || labelMatches
					? group.images
					: group.images.filter(image => matches(image.name));
				// Empty-folder groups (showEmptyFolders) stay visible only in the
				// unfiltered listing: an active search counts matching files.
				if (images.length === 0 && (query.length > 0 || group.images.length > 0)) {
					continue;
				}
				this.groupById.set(group.id, { group, label, images });
				for (const image of images) { this.itemById.set(image.id, image); }
				this.visibleGroups.push({
					id: group.id,
					label,
					imageIds: images.map(image => image.id),
					// Lets the webview recognize the root group bar even while its
					// HTML (which normally carries data-path) is still a placeholder.
					path: group.path,
				});
				visibleFiles += images.length;
			}
			this.viewCounts = {
				folders: this.visibleGroups.length,
				files: visibleFiles,
				totalFolders: this.recursiveGroups.length,
				totalFiles,
			};
			return;
		}

		const folders = this.contents?.subfolders ?? [];
		const images = this.contents?.images ?? [];
		const visibleFolders = query.length === 0
			? folders : folders.filter(folder => matches(folder.name));
		const visibleImages = query.length === 0
			? images : images.filter(image => matches(image.name));
		this.visibleFolderIds = visibleFolders.map(folder => folder.id);
		this.visibleImageIds = visibleImages.map(image => image.id);
		for (const folder of visibleFolders) { this.itemById.set(folder.id, folder); }
		for (const image of visibleImages) { this.itemById.set(image.id, image); }
		this.viewCounts = {
			folders: visibleFolders.length,
			files: visibleImages.length,
			totalFolders: folders.length,
			totalFiles: images.length,
		};
	}

	/**
	 * Generate HTML only for the ids the webview's current window needs.
	 * Group ids (recursive view headers) are answered with bar HTML.
	 */
	private postItems(webview: vscode.Webview, message: Record<string, any>) {
		if (this.disposed) { return; }
		if (message.revision !== this.viewRevision) { return; }
		if (typeof message.generation === "number" && message.generation !== this.contentGeneration) {
			return;
		}
		const ids: string[] = Array.isArray(message.ids)
			? message.ids.filter((id: unknown): id is string => typeof id === "string")
			: [];
		const requested = ids.slice(0, ITEM_PAGE_LIMIT);
		const provider = this.getProvider(webview);
		const items: Record<string, { html: string }> = {};
		const groupBars: Record<string, { html: string }> = {};
		const statTargets: utils.TStatTarget[] = [];

		for (const id of requested) {
			const group = this.groupById.get(id);
			if (group) {
				groupBars[id] = {
					html: provider.folderBarHTML(
						{ ...group.group, images: group.images },
						group.label,
					),
				};
				if (!group.group.statsLoaded) {
					statTargets.push({ id, kind: "folder", uri: group.group.uri });
				}
				continue;
			}
			const item = this.itemById.get(id);
			if (!item) { continue; }
			if ("isImage" in item) {
				items[id] = {
					html: provider.imageItemHTML(
						item,
						this.viewMode === "recursive" ? "grid" : this.viewMode,
					),
				};
				if (!item.statsLoaded) {
					statTargets.push({ id: item.id, kind: "image", uri: item.uri });
				}
			} else {
				items[id] = { html: provider.folderItemHTML(item, this.viewMode) };
				if (!item.statsLoaded) {
					statTargets.push({ id: item.id, kind: "folder", uri: item.uri });
				}
			}
		}

		webview.postMessage({
			command: "POST.gallery.responseItems",
			generation: this.contentGeneration,
			revision: this.viewRevision,
			requested,
			items,
			groupBars,
		});
		this.statVisibleItems(webview, statTargets, this.contentGeneration);
	}

	private async refresh(webview: vscode.Webview, reuseStats = false): Promise<boolean> {
		if (this.disposed) { return true; }
		// Let user navigation win: defer the rescan until the queue drains.
		if (this.navigationPending > 0) {
			this.refreshQueued = true;
			return true;
		}
		if (this.refreshing) {
			this.refreshQueued = true;
			// The queued scan runs next; report "not confirmed" so a caller
			// that needs a retry (paste) can schedule one if it fails.
			return false;
		}
		this.refreshing = true;
		// An explicit scan supersedes a debounced watcher scan for the same
		// changes; if this scan fails, re-arm that retry below.
		const hadPendingRefresh = this.refreshTimer !== undefined;
		this.clearScheduledRefresh();
		const generation = ++this.contentGeneration;
		// A successful scan after a missing root must rebuild the watchers: the
		// old ones were bound to a folder that no longer existed.
		const wasMissing = this.rootMissing;
		// Visible-stat requests from the previous listing must not block the new one.
		this.pendingStatIds.clear();
		this.clearFolderCounts();
		const rootUri = this.rootUri;
		const recursive = this.viewMode === "recursive";
		const token = this.beginScan();
		// Snapshot pending watcher changes. Events that arrive during this scan
		// are collected in a fresh set and trigger the next refresh.
		const changedSnapshot = this.changedUris;
		this.changedUris = new Set();
		const dirtySnapshot = this.dirtyWatcherUris;
		this.dirtyWatcherUris = new Set();
		const previousStats = reuseStats ? this.snapshotFileStats() : undefined;
		const restoreChanged = () => {
			for (const uri of changedSnapshot) { this.changedUris.add(uri); }
			for (const key of dirtySnapshot) { this.dirtyWatcherUris.add(key); }
		};
		const isStale = () => this.disposed
			|| generation !== this.contentGeneration
			|| recursive !== (this.viewMode === "recursive")
			|| rootUri.toString() !== this.rootUri.toString();
		try {
			this.statsChangedUris = changedSnapshot;
			if (recursive) {
				const groups = await utils.readRecursiveGroups(rootUri, token, {
					includeEmptyFolders: readRecursiveShowEmptyFolders(),
				});
				// findFiles returns an empty list for a missing root instead of
				// throwing; stat so a deleted folder is distinguishable from an
				// empty tree. Only FileNotFound may veto the empty scan.
				if (groups.length === 0) {
					await GalleryWebview.throwIfRootMissing(rootUri);
				}
				if (isStale()) { restoreChanged(); return true; }
				if (previousStats) {
					for (const group of groups) {
						this.restoreFileStats(group.images, previousStats, changedSnapshot, dirtySnapshot);
					}
				}
				this.recursiveGroups = this.customSorter.sortRecursive(groups);
				// refresh() can interrupt a still-loading initial scan; recursive
				// postView() still needs a root stub even though it has no folder list.
				if (!this.contents) {
					this.contents = utils.createFolderStub(this.rootUri);
				}
				this.contentsGeneration = generation;
				this.rootMissing = false;
				if (this.postView(webview)) {
					this.startStatsIfNeeded(webview, generation);
				}
			} else {
				const folder = await utils.readFolder(rootUri);
				if (isStale()) { restoreChanged(); return true; }
				if (previousStats) {
					this.restoreFileStats(folder.images, previousStats, changedSnapshot, dirtySnapshot);
				}
				this.contents = this.sortFolder(folder);
				this.contentsGeneration = generation;
				this.rootMissing = false;
				if (this.postView(webview)) {
					this.startStatsIfNeeded(webview, generation);
				}
			}
			if (wasMissing) {
				this.createFileWatcher();
				// createFileWatcher() clears a pending watcher refresh, but this
				// recovery keeps the same root: rescan once more so files created
				// after the scan snapshot are not missed.
				this.scheduleRefresh();
			}
		} catch (error) {
			restoreChanged();
			if (!token.isCancellationRequested) {
				if (generation === this.contentGeneration) {
					if (GalleryWebview.isFileNotFound(error)) {
						this.setMissingRoot(webview, generation);
					} else {
						this.resyncAfterFailedScan(webview, generation);
					}
				}
				// The cancelled watcher scan was the only retry for a
				// create/delete event; reschedule it now that this failed.
				if (hadPendingRefresh) { this.scheduleRefresh(); }
				this.showError(error);
			}
			return false;
		} finally {
			this.refreshing = false;
			this.drainQueuedRefresh();
		}
		return true;
	}

	/**
	 * A full stat pass is only needed when the active sort depends on it.
	 * Normal browsing stats just the items that enter the viewport.
	 */
	private startStatsIfNeeded(webview: vscode.Webview, generation: number) {
		if (!this.isStatDependentSort(this.customSorter.valueName)) { return; }
		void this.startStatsAll(webview, generation).catch(error => this.showError(error));
	}

	/**
	 * Stat every active entry and stream metadata in batches. This is the
	 * expensive path used only for size/date sorting, where a globally correct
	 * order is impossible without all sizes or timestamps.
	 */
	private async startStatsAll(webview: vscode.Webview, generation: number) {
		if (this.disposed || generation !== this.contentGeneration) { return; }
		// The listing for this generation must be committed; otherwise this pass
		// would snapshot the previous generation's objects and poison statsRun.
		if (this.contentsGeneration !== generation) { return; }
		if (this.statsRun && this.statsRun.generation === generation) { return; }
		if (this.statsProbe?.generation === generation) { return; }

		const viewMode = this.viewMode;
		const images = this.getActiveImages();
		// Recursive folder bars show the same hover card, so include their
		// folders in the stat pass that size/date sorting already pays for.
		const folders: Array<TSubfolder | TImageGroup> = viewMode === "recursive"
			? this.recursiveGroups
			: (this.contents?.subfolders ?? []);
		const imageById = new Map(images.map(image => [image.id, image]));
		const folderById = new Map(folders.map(folder => [folder.id, folder]));
		const startedAt = Date.now();

		// Entries that already carry metadata never need to be statted again in
		// this generation (their values cannot change without a new scan).
		const pendingImages = images.filter(image => !image.statsLoaded);
		const pendingFolders = folders.filter(folder => !folder.statsLoaded);
		if (pendingImages.length === 0 && pendingFolders.length === 0) {
			this.statsRun = { generation, done: true };
			this.finishStatsPass(webview, generation, viewMode, images, folders, startedAt);
			return;
		}

		// Probe before claiming statsRun so statVisibleItems can keep filling
		// the viewport while the (possibly slow) probe is in flight.
		this.statsProbe = { generation };
		let useFastStat = false;
		try {
			useFastStat = await this.canUseFastOperations(this.rootUri);
		} finally {
			if (this.statsProbe?.generation === generation) { this.statsProbe = undefined; }
		}
		if (this.disposed || generation !== this.contentGeneration) {
			if (this.statsRun?.generation === generation) { this.statsRun = undefined; }
			return;
		}
		this.statsRun = { generation, done: false };

		// Use Node fs for the bulk pass when the probe trusts it. Individual
		// entries still fall back to workspace.fs.stat on any Node error.
		const stat = useFastStat
			? async (uri: vscode.Uri) => (await fastStat(uri)) ?? await vscode.workspace.fs.stat(uri)
			: undefined;

		const targets: utils.TStatTarget[] = [
			...pendingImages.map(image => ({ id: image.id, kind: "image" as const, uri: image.uri })),
			...pendingFolders.map(folder => ({ id: folder.id, kind: "folder" as const, uri: folder.uri })),
		];
		const isCancelled = () => this.disposed || generation !== this.contentGeneration;

		void utils.statAll(targets, (results, done) => {
			if (isCancelled()) { return; }
			const { imageMetadata, folderMetadata } = this.updateMetadata(
				results, imageById, folderById,
			);
			webview.postMessage({
				command: "POST.gallery.responseMetadata",
				generation,
				images: imageMetadata,
				folders: folderMetadata,
				done,
			});
			if (!done) { return; }
			this.statsRun = { generation, done: true };
			this.finishStatsPass(webview, generation, viewMode, images, folders, startedAt);
		}, {
			concurrency: STAT_CONCURRENCY,
			batchSize: STAT_BATCH_SIZE,
			isCancelled,
			stat,
		}).catch(error => this.showError(error));
	}

	private finishStatsPass(
		webview: vscode.Webview,
		generation: number,
		viewMode: TViewMode,
		images: TImage[],
		folders: Array<TSubfolder | TImageGroup>,
		startedAt: number,
	) {
		if (this.disposed || generation !== this.contentGeneration) { return; }

		// Size/time sorts depend on the metadata that just finished loading.
		if (this.isStatDependentSort(this.customSorter.valueName)) {
			if (viewMode === "recursive") {
				this.recursiveGroups = this.customSorter.sortRecursive(this.recursiveGroups);
			} else if (this.contents) {
				this.contents = this.sortFolder(this.contents);
			}
			this.postView(webview);
		}

		const counts = countFiles(images);
		const imageSizeStat = utils.getImageSizeStat(
			images.filter(image => image.statsLoaded && image.isImage)
		);
		reporter.sendTelemetryEvent("gallery.statsLoaded", { "viewMode": viewMode }, {
			"duration": Date.now() - startedAt,
			"folderCount": folders.length,
			"imageCount": counts.imageCount,
			"fileCount": counts.fileCount,
			"imageSizeMean": imageSizeStat.mean,
			"imageSizeStd": imageSizeStat.std,
		});
	}

	/**
	 * Stat only the items the webview is about to render (plus a little
	 * look-ahead). Results are applied in place and streamed back so list
	 * columns and tooltips fill in as the user scrolls.
	 */
	private statVisibleItems(
		webview: vscode.Webview,
		targets: utils.TStatTarget[],
		generation: number,
	) {
		if (this.disposed || generation !== this.contentGeneration) { return; }
		if (this.contentsGeneration !== generation) { return; }
		// A full pass already covers everything for this generation.
		if (this.statsRun && this.statsRun.generation === generation) { return; }
		const fresh = targets.filter(target => this.pendingStatIds.get(target.id) !== generation);
		if (fresh.length === 0) { return; }
		for (const target of fresh) { this.pendingStatIds.set(target.id, generation); }

		const imageById = new Map<string, TImage>();
		const folderById = new Map<string, TSubfolder | TImageGroup>();
		for (const target of fresh) {
			const item = this.itemById.get(target.id);
			if (item) {
				if ("isImage" in item) { imageById.set(item.id, item); }
				else { folderById.set(item.id, item); }
				continue;
			}
			// Recursive folder bars are requested by group id, not as items.
			const group = this.groupById.get(target.id);
			if (group) { folderById.set(group.group.id, group.group); }
		}

		const isCancelled = () => this.disposed || generation !== this.contentGeneration;
		void utils.statAll(fresh, (results, done) => {
			const clearPending = () => {
				for (const target of fresh) {
					if (this.pendingStatIds.get(target.id) === generation) {
						this.pendingStatIds.delete(target.id);
					}
				}
			};
			if (isCancelled()) { clearPending(); return; }
			const { imageMetadata, folderMetadata } = this.updateMetadata(
				results, imageById, folderById,
			);
			webview.postMessage({
				command: "POST.gallery.responseMetadata",
				generation,
				images: imageMetadata,
				folders: folderMetadata,
				done,
			});
			if (done) { clearPending(); }
		}, {
			concurrency: VISIBLE_STAT_CONCURRENCY,
			batchSize: VISIBLE_STAT_BATCH_SIZE,
			isCancelled,
		}).catch(error => this.showError(error));
	}

	/**
	 * Count the direct children of a folder for its hover card. This is lazy
	 * on purpose: only folders the pointer actually hovers pay for a directory
	 * read, so scrolling and stat batches keep their previous cost.
	 */
	private async postFolderCounts(webview: vscode.Webview, id: string, uri: vscode.Uri) {
		const generation = this.contentGeneration;
		const cached = this.folderCounts.get(id);
		if (cached && cached.generation === generation) {
			webview.postMessage({
				command: "POST.gallery.responseFolderCounts",
				generation,
				id,
				folders: cached.folders,
				files: cached.files,
			});
			return;
		}
		const pendingKey = `${generation}:${id}`;
		if (this.pendingFolderCounts.has(pendingKey)) { return; }
		this.pendingFolderCounts.add(pendingKey);
		try {
			const counts = await this.countFolderEntries(uri);
			// The listing may have changed while the directory was being read;
			// a stale count would describe a folder the webview no longer shows.
			if (this.disposed || generation !== this.contentGeneration) { return; }
			if (!counts) {
				webview.postMessage({
					command: "POST.gallery.responseFolderCounts",
					generation,
					id,
					error: true,
				});
				return;
			}
			this.folderCounts.set(id, { generation, ...counts });
			webview.postMessage({
				command: "POST.gallery.responseFolderCounts",
				generation,
				id,
				folders: counts.folders,
				files: counts.files,
			});
		} finally {
			this.pendingFolderCounts.delete(pendingKey);
		}
	}

	private async countFolderEntries(uri: vscode.Uri) {
		// Node's streamed directory handle avoids materializing a huge name list
		// for folders with thousands of entries.
		if (await this.canUseFastOperations(uri)) {
			const counts = await fastCountEntries(uri);
			if (counts) { return counts; }
		}
		try {
			const entries = await vscode.workspace.fs.readDirectory(uri);
			let folders = 0;
			for (const [, type] of entries) {
				if ((type & vscode.FileType.Directory) !== 0) { folders++; }
			}
			return { folders, files: entries.length - folders };
		} catch {
			return undefined;
		}
	}

	/**
	 * Generate or fetch thumbnails for the ids the webview currently mounts.
	 * Each result is posted as soon as it is ready (the store bounds actual
	 * decoding concurrency), so the first card does not wait for the window.
	 */
	private async serveThumbnails(
		webview: vscode.Webview,
		bucket: TThumbnailBucket,
		ids: string[],
	) {
		if (!thumbnailStore) { return; }
		const generation = this.contentGeneration;
		const post = (images: Record<string, { src?: string, fallback?: boolean }>) => {
			if (this.disposed || generation !== this.contentGeneration) { return; }
			webview.postMessage({
				command: "POST.gallery.responseThumbnails",
				generation,
				bucket,
				images,
				done: false,
			});
		};
		await Promise.all(ids.map(async id => {
			const item = this.itemById.get(id);
			if (!item || !("isImage" in item) || !item.isImage) { return; }
			if (!canGenerateThumbnail(item)) {
				post({ [id]: { fallback: true } });
				return;
			}
			const file = await thumbnailStore!.getOrCreate(item.uri, item.size, bucket);
			if (this.disposed || generation !== this.contentGeneration) { return; }
			if (!file) {
				post({ [id]: { fallback: true } });
				return;
			}
			// Cache-bust on the thumbnail file itself, not the source: mtime may
			// still be 0 here, and a regenerated file gets a fresh stamp even
			// when the source keeps the same URI.
			let stamp = 0;
			try {
				stamp = (await vscode.workspace.fs.stat(file)).mtime;
			} catch {
				// The file disappeared between generation and serving; the
				// webview will fall back to the original on a load error.
			}
			const url = webview.asWebviewUri(file).toString();
			const separator = url.includes("?") ? "&" : "?";
			post({ [id]: { src: `${url}${separator}t=${stamp}` } });
		}));
		if (this.disposed || generation !== this.contentGeneration) { return; }
		webview.postMessage({
			command: "POST.gallery.responseThumbnails",
			generation,
			bucket,
			images: {},
			done: true,
		});
	}

	private clearFolderCounts() {
		this.folderCounts.clear();
		this.pendingFolderCounts.clear();
	}

	/** Apply stat results to the item objects and build the metadata payload. */
	private updateMetadata(
		results: utils.TStatResult[],
		imageById: Map<string, TImage>,
		folderById: Map<string, TSubfolder | TImageGroup>,
	) {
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
				const previousMtime = this.knownMtimes.get(image.id);
				image.size = result.stat.size;
				image.mtime = result.stat.mtime;
				image.ctime = result.stat.ctime;
				image.statsLoaded = true;
				this.knownMtimes.set(image.id, image.mtime);
				imageMetadata[image.id] = {
					size: image.size,
					mtime: image.mtime,
					ctime: image.ctime,
					changed: this.statsChangedUris.has(image.uri.toString())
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
		return { imageMetadata, folderMetadata };
	}

	private async navigateTo(
		uri: vscode.Uri,
		webview: vscode.Webview,
		direction: "into" | "up" | "path",
		pathRequestId?: number,
	) {
		if (this.disposed) { return; }
		const generation = ++this.contentGeneration;
		const token = this.beginScan();
		const recursive = this.viewMode === "recursive";
		const changedSnapshot = new Set(this.changedUris);
		this.clearScheduledRefresh();

		let folder: TFolder;
		let groups: TImageGroup[] | undefined;
		try {
			if (recursive) {
				// The recursive view only needs the root name/path from this.contents.
				groups = await utils.readRecursiveGroups(uri, token, {
					includeEmptyFolders: readRecursiveShowEmptyFolders(),
				});
				// findFiles returns [] for a missing root; stat to distinguish
				// a deleted folder from an empty tree. Only FileNotFound may
				// abort the navigation.
				if (groups.length === 0) {
					await GalleryWebview.throwIfRootMissing(uri);
				}
				folder = utils.createFolderStub(uri);
			} else {
				folder = await utils.readFolder(uri);
			}
		} catch (error) {
			if (!token.isCancellationRequested) {
				// The target may be gone while the current root still exists;
				// only enter the missing state when the root itself is gone.
				const rootMissing = GalleryWebview.isFileNotFound(error)
					&& await this.isCurrentRootMissing();
				if (generation === this.contentGeneration) {
					if (rootMissing) {
						this.setMissingRoot(webview, generation);
					} else {
						this.resyncAfterFailedScan(webview, generation);
						// The navigation cancelled a pending watcher refresh;
						// rescan so the vanished target leaves the old listing.
						if (GalleryWebview.isFileNotFound(error)) { this.scheduleRefresh(); }
					}
				}
				this.showError(error);
			}
			// Settle the path box whether the scan failed or a newer scan
			// cancelled it; the newer content does not carry this request id.
			// (No-op for into/up navigation and for superseded path requests.)
			this.finishPathRequest(webview, pathRequestId);
			return;
		}

		// A newer scan or a view-mode change that crosses the recursive boundary
		// supersedes this navigation.
		if (this.disposed || generation !== this.contentGeneration) {
			this.finishPathRequest(webview, pathRequestId);
			return;
		}
		if (recursive !== (this.viewMode === "recursive")) {
			this.finishPathRequest(webview, pathRequestId);
			return;
		}

		// The target may be outside the workspace; extend localResourceRoots so
		// its images can be loaded by the webview.
		this.ensureResourceRoot(uri);
		this.rootUri = uri;
		this.contents = recursive ? folder : this.sortFolder(folder);
		if (groups) {
			this.recursiveGroups = this.customSorter.sortRecursive(groups);
		}
		this.contentsGeneration = generation;
		this.rootMissing = false;
		// Search is per-folder; browsing elsewhere starts from the full listing.
		this.searchQuery = "";
		this.statsChangedUris = changedSnapshot;
		this.pendingStatIds.clear();
		this.clearFolderCounts();
		this.panel.title = this.title();
		if (this.postView(webview, pathRequestId)) {
			// Pending change events may belong to the new subtree; pass them
			// through so their thumbnails are refreshed instead of discarded.
			this.startStatsIfNeeded(webview, generation);
		} else {
			this.finishPathRequest(webview, pathRequestId);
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

	private pruneExpectedWatcherChanges(now: number) {
		// Deleting many items registers one entry per item; prune at most once
		// per second so registration stays O(1) amortized per item.
		if (now - this.lastExpectedWatcherPrune < 1000) { return; }
		this.lastExpectedWatcherPrune = now;
		if (this.expectedWatcherUris.size > 0) {
			for (const [key, entry] of this.expectedWatcherUris) {
				if (entry.expires < now) { this.expectedWatcherUris.delete(key); }
			}
		}
		if (this.expectedWatcherFolders.size > 0) {
			for (const [key, entry] of this.expectedWatcherFolders) {
				if (entry.expires < now) { this.expectedWatcherFolders.delete(key); }
			}
		}
	}

	/**
	 * Remember a watcher event that our own file operation will produce.
	 * Only that exact change type is ignored: restoring a deleted file or
	 * editing a moved file within the TTL still triggers a rescan.
	 *
	 * `matchDescendants` is for folders whose whole subtree moved/disappeared
	 * (delete, move source). A moved folder's destination only suppresses the
	 * folder's own create event, so a new file created inside it by another
	 * program still refreshes the view.
	 */
	private expectWatcherChange(
		uri: vscode.Uri,
		isFolder: boolean,
		changeType: TWatcherChangeType,
		matchDescendants = isFolder,
	) {
		const now = Date.now();
		this.pruneExpectedWatcherChanges(now);
		const expires = now + EXPECTED_WATCHER_EVENT_TTL;

		if (isFolder) {
			const key = uri.toString();
			const existing = this.expectedWatcherFolders.get(key);
			if (existing && existing.expires >= now) {
				existing.changeTypes.add(changeType);
				existing.expires = expires;
				existing.matchDescendants = existing.matchDescendants || matchDescendants;
				return;
			}
			this.expectedWatcherFolders.set(key, {
				uri,
				expires,
				changeTypes: new Set([changeType]),
				matchDescendants,
			});
			return;
		}

		const key = uri.toString();
		const existing = this.expectedWatcherUris.get(key);
		if (existing && existing.expires >= now) {
			existing.changeTypes.add(changeType);
			existing.expires = expires;
			return;
		}
		this.expectedWatcherUris.set(key, { expires, changeTypes: new Set([changeType]) });
	}

	/** Whether a watcher event belongs to a recent delete/move (possibly inside a moved folder). */
	private isExpectedWatcherChange(uri: vscode.Uri, changeType: TWatcherChangeType) {
		const now = Date.now();
		this.pruneExpectedWatcherChanges(now);
		const key = uri.toString();
		const entry = this.expectedWatcherUris.get(key);
		if (entry && entry.expires >= now && entry.changeTypes.has(changeType)) { return true; }
		// A folder's own event (matchDescendants=false, e.g. a move destination).
		const folderEntry = this.expectedWatcherFolders.get(key);
		if (folderEntry && folderEntry.expires >= now && folderEntry.changeTypes.has(changeType)) {
			return true;
		}
		// Descendants of a folder whose whole subtree moved/disappeared.
		for (const folder of this.expectedWatcherFolders.values()) {
			if (folder.expires < now || !folder.matchDescendants
				|| !folder.changeTypes.has(changeType)) { continue; }
			if (utils.isEqualOrParentUri(uri, folder.uri)) { return true; }
		}
		return false;
	}

	/** Whether a watcher event is under a files.exclude / search.exclude path. */
	private isExcludedWatcherPath(uri: vscode.Uri) {
		if (this.scanExcludePatterns.length === 0) { return false; }
		const eventPath = this.watcherExcludeWindows ? uri.path.toLowerCase() : uri.path;
		const relative = path.posix.relative(this.watcherExcludeRootPath, eventPath);
		if (!relative || relative.startsWith('..')) { return false; }
		return utils.matchesScanExclude(relative, this.scanExcludePatterns);
	}

	private createFileWatcher() {
		this.watcher?.dispose();
		this.watcherDisposables.forEach(disposable => disposable.dispose());
		this.watcherDisposables = [];
		// A pending refresh belongs to the previous root/watcher.
		this.clearScheduledRefresh();

		// Recursive view lists every file, so watch everything below the root.
		const recursive = this.viewMode === "recursive";
		const pattern = recursive ? '**/*' : '*';
		this.scanExcludePatterns = recursive ? utils.getScanExcludePatterns() : [];
		this.watcherExcludeWindows = process.platform === 'win32';
		this.watcherExcludeRootPath = this.watcherExcludeWindows
			? this.rootUri.path.toLowerCase()
			: this.rootUri.path;
		this.watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(this.rootUri, pattern)
		);
		const onChange = (changeType: "create" | "delete" | "change", uri: vscode.Uri) => {
			// A change under an excluded folder (e.g. .git/index during a commit)
			// cannot alter the recursive listing; skip the full rescan.
			if (this.isExcludedWatcherPath(uri)) { return; }
			// A changed source must never serve its old cached thumbnail, even
			// when the event belongs to one of our own operations.
			void thumbnailStore?.invalidate(uri);
			// A delete/rename/move can invalidate a Cut/Copy source. Re-check
			// after a short delay (atomic saves also report delete/create). This
			// includes our own deletes: deleting a cut item must still prune it.
			if (changeType === "delete") { this.scheduleClipboardPrune(uri); }
			// Our own delete/move already triggers an explicit refresh; a watcher
			// rescan on top of it would scan and stat everything twice. Match the
			// change type too, so a restored/re-created file still triggers one.
			if (this.isExpectedWatcherChange(uri, changeType)) { return; }
			// Any external event is evidence that reusing this entry's metadata
			// would be unsafe (an atomic save reports create/delete, not change).
			this.dirtyWatcherUris.add(GalleryWebview.watcherUriKey(uri));
			if (changeType === "change") {
				// Force the thumbnail reload even if the previous mtime was never recorded.
				this.changedUris.add(uri.toString());
			}
			const counts = this.getActiveCounts();
			reporter.sendTelemetryEvent("gallery.createFileWatcher.change", {
				"changeType": changeType,
			}, {
				"folderCount": counts.folders,
				"imageCount": counts.imageCount,
				"fileCount": counts.fileCount,
			});
			this.scheduleRefresh();
		};
		this.watcher.onDidCreate(uri => onChange("create", uri), undefined, this.watcherDisposables);
		this.watcher.onDidDelete(uri => onChange("delete", uri), undefined, this.watcherDisposables);
		this.watcher.onDidChange(uri => onChange("change", uri), undefined, this.watcherDisposables);

		// The root's own watcher may stop reporting once the folder itself is
		// deleted. Watch the parent for delete/create of the root so the panel
		// notices a missing folder without a manual refresh, and recovers when
		// the folder is re-created.
		const parentUri = utils.getParentUri(this.rootUri);
		if (parentUri) {
			const parentWatcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(parentUri, '*')
			);
			const isRootUri = (uri: vscode.Uri) =>
				utils.isEqualOrParentUri(uri, this.rootUri)
				&& utils.isEqualOrParentUri(this.rootUri, uri);
			const onRootChange = (uri: vscode.Uri) => {
				if (isRootUri(uri)) { this.scheduleRefresh(); }
			};
			parentWatcher.onDidDelete(uri => {
				if (!isRootUri(uri)) { return; }
				this.scheduleClipboardPrune(uri);
				this.scheduleRefresh();
			}, undefined, this.watcherDisposables);
			parentWatcher.onDidCreate(onRootChange, undefined, this.watcherDisposables);
			this.watcherDisposables.push(parentWatcher);
		}
	}

	/** Whether any of `ids` is still present in the active listing. */
	private containsAnyItem(ids: Set<string>) {
		if (ids.size === 0) { return false; }
		if (this.getActiveImages().some(file => ids.has(file.id))) { return true; }
		if (this.contents?.subfolders.some(folder => ids.has(folder.id))) { return true; }
		return this.recursiveGroups.some(group => ids.has(group.id));
	}

	private resolveItems(ids: unknown[]): TItem[] {
		const idSet = new Set(ids.filter((id): id is string => typeof id === "string"));
		const items: TItem[] = [];
		const seen = new Set<string>();

		for (const image of this.getActiveImages()) {
			if (idSet.has(image.id) && !seen.has(image.id)) {
				seen.add(image.id);
				items.push({
					id: image.id,
					kind: image.isImage ? "image" : "file",
					name: image.name,
					uri: image.uri,
				});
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

	/**
	 * Parallelism for one delete/move/paste batch. The setting is clamped, and
	 * capped for the OS Trash and non-local file systems where 16+ concurrent
	 * shell/provider operations can be slower or fail.
	 */
	private getFileOperationConcurrency(uris: readonly vscode.Uri[], useTrash: boolean) {
		const configured = vscode.workspace.getConfiguration('fexp', this.rootUri)
			.get<number>('fileOperationConcurrency', FILE_OPERATION_CONCURRENCY);
		const requested = typeof configured === 'number' && Number.isFinite(configured)
			? Math.floor(configured)
			: FILE_OPERATION_CONCURRENCY;
		let limit = Math.max(1, Math.min(FILE_OPERATION_CONCURRENCY_MAX, requested));
		if (useTrash || uris.some(uri => uri.scheme !== 'file')) {
			limit = Math.min(limit, FILE_OPERATION_CONCURRENCY_SAFE);
		}
		return limit;
	}

	/**
	 * Read a folder's entry names once so a large paste/move can check conflicts
	 * without one stat round-trip per item. Returns undefined when a name
	 * snapshot is not a safe substitute (macOS case folding/NFC-NFD, virtual file
	 * systems, small batches, or readDirectory failure); callers then keep the
	 * per-item stat path.
	 */
	private async getNameSnapshot(
		target: vscode.Uri,
		itemCount: number,
		concurrency: number,
	): Promise<{ names: Set<string>, key: (name: string) => string } | undefined> {
		if (itemCount < Math.max(NAME_SNAPSHOT_MIN_ITEMS, concurrency * 2)) { return undefined; }
		if (!utils.canSnapshotFolderNames(target)) { return undefined; }
		const key = (name: string) => utils.fileNameKey(target, name);
		try {
			const entries = await vscode.workspace.fs.readDirectory(target);
			return { names: new Set(entries.map(([name]) => key(name))), key };
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether any URI in `first` equals, contains, or is contained by a URI in
	 * `second`. Lexical containment is checked first; when the Node fs fast
	 * path is confirmed, both sides are also resolved through symlinks/junctions
	 * so aliases (and macOS case spellings) cannot hide an overlap.
	 */
	private async urisOverlap(
		first: readonly vscode.Uri[],
		second: readonly vscode.Uri[],
	): Promise<boolean> {
		if (first.length === 0 || second.length === 0) { return false; }
		const overlaps = (a: vscode.Uri, b: vscode.Uri) =>
			utils.isEqualOrParentUri(a, b) || utils.isEqualOrParentUri(b, a);
		if (first.some(a => second.some(b => overlaps(a, b)))) { return true; }
		let probeUsable = false;
		for (const uri of [...first, ...second]) {
			if (uri.scheme !== 'file') { continue; }
			if (await this.canUseFastOperations(uri)) {
				probeUsable = true;
				break;
			}
		}
		if (!probeUsable) { return false; }
		const [canonicalFirst, canonicalSecond] = await Promise.all([
			utils.mapConcurrent(first, 16, async uri => (await fastRealpath(uri)) ?? uri),
			utils.mapConcurrent(second, 16, async uri => (await fastRealpath(uri)) ?? uri),
		]);
		return canonicalFirst.some(a => canonicalSecond.some(b => overlaps(a, b)));
	}

	/**
	 * Whether any item overlaps the sources or destination of a paste that is
	 * currently running (possibly in another tab). Deleting, moving or renaming
	 * a path while a cut/copy is reading the same tree can leave partial results.
	 */
	private pastesOverlap(items: readonly { uri: vscode.Uri }[]) {
		return this.urisOverlap(items.map(item => item.uri), panelClipboard.pastingUris());
	}

	private async rejectIfPasteOverlap(
		items: readonly { uri: vscode.Uri }[],
		webview: vscode.Webview,
	) {
		if (!(await this.pastesOverlap(items))) { return false; }
		vscode.window.showInformationMessage(t('gallery.info.pasteInProgress'));
		this.postError(webview);
		return true;
	}

	/** Whether a paste's sources/target overlap a delete/move/rename in flight. */
	private async rejectIfMutationOverlap(
		uris: readonly vscode.Uri[],
		webview: vscode.Webview,
	) {
		if (!(await this.urisOverlap(uris, panelClipboard.mutationUris()))) { return false; }
		vscode.window.showInformationMessage(t('gallery.info.operationInProgress'));
		this.postError(webview);
		return true;
	}

	/** Register the paths a delete/move/rename is about to touch. */
	private tryBeginMutation(
		uris: readonly vscode.Uri[],
		webview: vscode.Webview,
	) {
		if (panelClipboard.beginMutation(this, uris)) { return true; }
		// A paste started during the async overlap check; reject rather than
		// race it now that the operations are about to start.
		vscode.window.showInformationMessage(t('gallery.info.pasteInProgress'));
		this.postError(webview);
		return false;
	}

	private endMutation() {
		panelClipboard.endMutation(this);
	}

	private async deleteItems(ids: unknown[], webview: vscode.Webview) {
		// Resolve against the listing the webview is showing: unlike
		// resolveItems(), this also includes recursive folder bars (including
		// empty-folder groups) so right-click Delete can remove the folder.
		const items = this.resolveDisplayedItems(ids);
		if (items.length === 0) { this.postError(webview); return; }
		if (await this.rejectIfPasteOverlap(items, webview)) { return; }
		// Files directly in the gallery root produce a group bar whose folder
		// is the root itself; deleting it recursively would wipe the folder
		// open in the panel (same case renameItem() refuses).
		if (GalleryWebview.includesRootFolder(items, this.rootUri)) {
			vscode.window.showErrorMessage(t('gallery.error.cannotDeleteRoot'));
			this.postError(webview);
			return;
		}
		const itemIds = new Set(items.map(item => item.id));

		// In a remote workspace the extension host sees remote files as `file:`
		// URIs (VS Code maps them to `vscode-remote:` on the UI side), but that
		// provider has no trash capability. Only local workspaces use the OS
		// trash; remote workspaces always delete permanently.
		const isRemote = (vscode.env.remoteName ?? "").length > 0;
		const enableTrash = vscode.workspace.getConfiguration('files').get<boolean>('enableTrash', true);
		const useTrash = enableTrash && !isRemote
			&& items.every(item => item.uri.scheme === "file");
		const verb = useTrash
			? t('gallery.dialog.delete.buttonTrash')
			: t('gallery.dialog.delete.buttonPermanent');

		const names = items.slice(0, 10).map(
			item => `${itemKindLabel(item.kind)}: ${item.name}`
		);
		if (items.length > 10) { names.push(t('gallery.dialog.delete.moreNames', items.length - 10)); }
		const detailLines = [
			useTrash
				? t('gallery.dialog.delete.trashDetail')
				: t('gallery.dialog.delete.permanentDetail'),
			...(items.some(item => item.kind === "folder")
				? [t('gallery.dialog.delete.folderDetail')] : []),
			"",
			...names,
		];
		const detail = detailLines.join("\n");

		const confirmation = await vscode.window.showWarningMessage(
			t(useTrash
				? (items.length === 1
					? 'gallery.dialog.delete.titleTrashOne'
					: 'gallery.dialog.delete.titleTrashOther')
				: (items.length === 1
					? 'gallery.dialog.delete.titlePermanentOne'
					: 'gallery.dialog.delete.titlePermanentOther'), items.length),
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
			"fileCount": items.filter(item => item.kind === "file").length,
		});
		if (confirmation !== verb) { this.postError(webview); return; }
		// The confirmation dialog can stay open long enough for another tab to
		// start a paste on these paths; re-check before touching them.
		if (await this.rejectIfPasteOverlap(items, webview)) { return; }

		// Delete in parallel: every awaited request is a full round-trip to the
		// file service (and to the remote host in SSH workspaces).
		const operationLimit = this.getFileOperationConcurrency(
			items.map(item => item.uri),
			useTrash,
		);
		if (!this.tryBeginMutation(items.map(item => item.uri), webview)) { return; }
		let results: Array<string | undefined>;
		try {
			results = await utils.mapConcurrent(
				items,
				operationLimit,
				async (item) => {
					this.expectWatcherChange(item.uri, item.kind === "folder", "delete");
					try {
						await vscode.workspace.fs.delete(item.uri, {
							recursive: item.kind === "folder",
							useTrash,
						});
						return undefined;
					} catch (error) {
						return `${item.name}: ${error instanceof Error ? error.message : String(error)}`;
					}
				},
			);
		} finally {
			this.endMutation();
		}
		const errors = results.filter((message): message is string => typeof message === "string");
		await this.refresh(webview, true);
		// If the post-operation rescan failed, the old listing (with the
		// deleted rows) is re-posted and our watcher events were suppressed;
		// schedule one retry instead of staying stale forever.
		if (this.containsAnyItem(itemIds)) { this.scheduleRefresh(); }
		if (errors.length > 0) {
			vscode.window.showErrorMessage(
				t('gallery.error.failedToDelete', errors.length, errors.join("; "))
			);
		}
	}

	private async moveItems(ids: unknown[], targetFolderId: unknown, webview: vscode.Webview) {
		const target: TSubfolder | TImageGroup | undefined = this.viewMode === "recursive"
			? this.recursiveGroups.find(group => group.id === targetFolderId)
			: this.contents?.subfolders.find(folder => folder.id === targetFolderId);
		if (!target) { this.postError(webview); return; }

		const items = this.resolveItems(ids);
		if (items.length === 0) { this.postError(webview); return; }
		if (await this.rejectIfPasteOverlap(items, webview)) { return; }
		if (items.some(item => item.id === target.id)) {
			vscode.window.showErrorMessage(t('gallery.error.moveIntoSelf'));
			this.postError(webview);
			return;
		}

		await this.moveResolvedItems(items, target, webview, "gallery.messageListener.moveItems");
	}

	/** Move the selection into a folder outside the current listing. */
	private async moveToFolder(ids: unknown[], webview: vscode.Webview) {
		// Unlike resolveItems(), this also resolves recursive group headers so a
		// whole subfolder can be moved out of the tree.
		const items = this.resolveClipboardItems(ids);
		if (items.length === 0) { this.postError(webview); return; }
		if (GalleryWebview.includesRootFolder(items, this.rootUri)) {
			vscode.window.showErrorMessage(t('gallery.error.cannotMoveRoot'));
			this.postError(webview);
			return;
		}
		if (await this.rejectIfPasteOverlap(items, webview)) { return; }

		const targetUri = await this.pickMoveTargetFolder(items);
		if (!targetUri || this.disposed) { this.postError(webview); return; }
		// The folder picker can stay open while another tab starts a paste.
		if (await this.rejectIfPasteOverlap(items, webview)) { return; }
		const targetName = utils.getUriName(targetUri);

		if (items.some(item => item.kind === "folder"
			&& utils.isEqualOrParentUri(targetUri, item.uri))) {
			vscode.window.showErrorMessage(t('gallery.error.moveIntoSelfOrSubfolder'));
			this.postError(webview);
			return;
		}
		if (items.every(item => GalleryWebview.isDirectChildOf(item, targetUri))) {
			vscode.window.showInformationMessage(
				t(items.length === 1
					? 'gallery.info.alreadyInTarget.one'
					: 'gallery.info.alreadyInTarget.other', targetName)
			);
			this.postError(webview);
			return;
		}

		await this.moveResolvedItems(
			items,
			{ uri: targetUri, name: targetName },
			webview,
			"gallery.messageListener.moveToFolder",
		);
	}

	/** Whether `items` contains the folder currently open in this gallery. */
	private static includesRootFolder(items: readonly TItem[], rootUri: vscode.Uri) {
		return items.some(item => item.kind === "folder"
			&& utils.isSameFolderUri(item.uri, rootUri));
	}

	/** Windows drive letters and UNC authorities compare case-insensitively. */
	private static folderUriKey(uri: vscode.Uri) {
		return utils.isWindowsFileUri(uri) ? uri.toString().toLowerCase() : uri.toString();
	}

	/** Direct subfolders of `folderUri` sorted by name, or undefined if unreadable. */
	private async readSubfolders(folderUri: vscode.Uri): Promise<vscode.Uri[] | undefined> {
		try {
			const entries = await vscode.workspace.fs.readDirectory(folderUri);
			return entries
				.filter(([, type]) => (type & vscode.FileType.Directory) !== 0)
				.map(([name]) => name)
				.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
				.map(name => vscode.Uri.joinPath(folderUri, name));
		} catch {
			return undefined;
		}
	}

	/**
	 * Browse folders in a QuickPick (like VS Code's Open Folder): subfolders
	 * are listed and selecting one enters it; "Use this folder" selects the
	 * folder currently shown. Workspace folders and the gallery root stay one
	 * click away, and a path can still be typed directly.
	 */
	private async pickMoveTargetFolder(items: readonly TItem[]): Promise<vscode.Uri | undefined> {
		const start = this.rootUri;
		let current = start;
		const placeholder = items.length === 1
			? t('gallery.quickPick.moveOne.placeholder', items[0].name)
			: t('gallery.quickPick.moveMany.placeholder', items.length);

		while (!this.disposed) {
			const subfolders = await this.readSubfolders(current);
			if (!subfolders) {
				vscode.window.showErrorMessage(
					t('gallery.error.folderNotFound', utils.getAbsolutePath(current))
				);
				if (GalleryWebview.folderUriKey(current) === GalleryWebview.folderUriKey(start)) {
					return this.promptMoveTargetPath();
				}
				current = start;
				continue;
			}

			const picks: TMovePickItem[] = [];
			const currentPath = utils.getAbsolutePath(current);
			const isRoot = GalleryWebview.folderUriKey(current)
				=== GalleryWebview.folderUriKey(start);
			picks.push({
				label: t('gallery.quickPick.selectThisFolder'),
				description: isRoot
					? `${currentPath} · ${t('gallery.quickPick.currentGalleryFolder')}`
					: currentPath,
				action: "select",
			});

			const parent = utils.getParentUri(current);
			if (parent) {
				picks.push({
					label: t('gallery.quickPick.parentFolder'),
					description: utils.getAbsolutePath(parent),
					action: "navigate",
					uri: parent,
				});
			}

			const shortcuts: TMovePickItem[] = [];
			const seenShortcuts = new Set<string>([GalleryWebview.folderUriKey(current)]);
			if (!isRoot) {
				seenShortcuts.add(GalleryWebview.folderUriKey(start));
				shortcuts.push({
					label: `$(folder-opened) ${utils.getUriName(start)}`,
					description: `${utils.getAbsolutePath(start)} · ${t('gallery.quickPick.currentGalleryFolder')}`,
					action: "navigate",
					uri: start,
				});
			}
			for (const folder of vscode.workspace.workspaceFolders ?? []) {
				const key = GalleryWebview.folderUriKey(folder.uri);
				if (seenShortcuts.has(key)) { continue; }
				seenShortcuts.add(key);
				shortcuts.push({
					label: `$(folder) ${folder.name}`,
					description: utils.getAbsolutePath(folder.uri),
					action: "navigate",
					uri: folder.uri,
				});
			}
			if (shortcuts.length > 0) {
				picks.push({
					label: t('gallery.quickPick.shortcuts'),
					kind: vscode.QuickPickItemKind.Separator,
				});
				picks.push(...shortcuts);
			}

			if (subfolders.length > 0) {
				picks.push({
					label: t('gallery.quickPick.subfolders'),
					kind: vscode.QuickPickItemKind.Separator,
				});
				for (const uri of subfolders) {
					picks.push({
						label: `$(folder) ${utils.getUriName(uri)}`,
						description: utils.getAbsolutePath(uri),
						action: "navigate",
						uri,
					});
				}
			} else {
				picks.push({
					label: t('gallery.quickPick.noSubfolders'),
					description: currentPath,
				});
			}

			picks.push({
				label: t('gallery.quickPick.enterFolderPath'),
				description: t('gallery.quickPick.enterFolderPathDescription'),
				action: "input",
			});

			const picked = await vscode.window.showQuickPick(picks, {
				title: `${t('gallery.quickPick.browseTitle')} — ${currentPath}`,
				placeHolder: placeholder,
				matchOnDescription: true,
			});
			if (!picked) { return undefined; }
			if (picked.kind === vscode.QuickPickItemKind.Separator) { continue; }
			if (picked.action === "select") { return current; }
			if (picked.action === "input") { return this.promptMoveTargetPath(); }
			if (picked.action === "navigate" && picked.uri) {
				current = picked.uri;
			}
			// An informational row (e.g. "No subfolders") reopens the picker.
		}
		return undefined;
	}

	/** Ask for a folder path until an existing folder is entered (Esc cancels). */
	private async promptMoveTargetPath(): Promise<vscode.Uri | undefined> {
		let value = utils.getAbsolutePath(this.rootUri);
		while (!this.disposed) {
			const input = await vscode.window.showInputBox({
				prompt: t('gallery.input.moveToFolder.prompt'),
				placeHolder: t('gallery.input.moveToFolder.placeholder'),
				value,
				valueSelection: [value.length, value.length],
				validateInput: (text) => text.trim() && utils.resolveFolderPath(this.rootUri, text)
					? undefined : t('gallery.input.moveToFolder.invalid'),
			});
			if (input === undefined || this.disposed) { return undefined; }

			const target = utils.resolveFolderPath(this.rootUri, input.trim());
			if (!target) {
				value = input;
				await vscode.window.showErrorMessage(t('gallery.error.invalidFolderPath', input.trim()));
				continue;
			}
			try {
				const stat = await vscode.workspace.fs.stat(target);
				if (stat.type & vscode.FileType.Directory) { return target; }
				value = input;
				await vscode.window.showErrorMessage(t('gallery.error.notAFolder', input.trim()));
			} catch {
				value = input;
				await vscode.window.showErrorMessage(t('gallery.error.folderNotFound', input.trim()));
			}
		}
		return undefined;
	}

	/** Whether `item` already sits directly inside `folder`. */
	private static isDirectChildOf(item: TItem, folder: vscode.Uri) {
		const parent = utils.getParentFolderPath(item.uri.path);
		return utils.isWindowsFileUri(folder)
			? parent.toLowerCase() === folder.path.toLowerCase()
			: parent === folder.path;
	}

	/**
	 * Move resolved items into `target`, refusing to overwrite and skipping
	 * items already there. Shared by in-gallery drag/drop and Move to Folder.
	 */
	private async moveResolvedItems(
		items: TItem[],
		target: { uri: vscode.Uri, name: string },
		webview: vscode.Webview,
		telemetryEvent: string,
	) {
		// in the recursive view a group header is a drop target; ignore images
		// that already live in that folder. getParentFolderPath() matches the
		// group URI normalization (a drive root is "/c:/", dirname is "/c:").
		const movable = items.filter(item => !GalleryWebview.isDirectChildOf(item, target.uri));
		if (movable.length === 0) { this.postError(webview); return; }
		if (await this.rejectIfPasteOverlap([...movable, { uri: target.uri }], webview)) { return; }
		const itemIds = new Set(movable.map(item => item.id));

		// Windows/NTFS (local or remote) treats README.md and Readme.md as the
		// same destination; a case-sensitive check would let both through and
		// one concurrent rename could silently overwrite the other. Compare
		// decoded names: percent-encoded URI text defeats Unicode folding.
		const destinations = new Map<string, string>();
		const duplicateNames = new Set<string>();
		for (const item of movable) {
			const key = utils.fileNameKey(target.uri, item.name);
			const existing = destinations.get(key);
			if (existing !== undefined) {
				// Mark both colliding names so neither reaches the rename loop.
				duplicateNames.add(existing);
				duplicateNames.add(item.name);
			} else {
				destinations.set(key, item.name);
			}
		}
		const operationLimit = this.getFileOperationConcurrency(
			[...movable.map(item => item.uri), target.uri],
			false,
		);
		// One directory read replaces one stat round-trip per item for large
		// batches; small batches keep the cheaper per-item stat. The fast-path
		// probe is independent of it, so both run in one wave.
		const [existingNames, useFastPath] = await Promise.all([
			this.getNameSnapshot(target.uri, movable.length, operationLimit),
			this.canUseFastOperations(target.uri),
		]);
		const conflictChecks = await utils.mapConcurrent(
			movable,
			operationLimit,
			async (item) => {
				if (duplicateNames.has(item.name)) { return item.name; }
				if (existingNames) {
					return existingNames.names.has(existingNames.key(item.name))
						? item.name // destination already exists
						: undefined; // destination is free
				}
				const destination = vscode.Uri.joinPath(target.uri, item.name);
				try {
					await vscode.workspace.fs.stat(destination);
					return item.name; // destination already exists
				} catch {
					return undefined; // destination is free
				}
			},
		);
		const conflicts = [...new Set(
			conflictChecks.filter((name): name is string => typeof name === "string")
		)];
		if (conflicts.length > 0) {
			vscode.window.showErrorMessage(
				t('gallery.error.moveConflict', target.name, conflicts.join(", "))
			);
			this.postError(webview);
			return;
		}
		if (await this.rejectIfPasteOverlap([...movable, { uri: target.uri }], webview)) { return; }

		if (!this.tryBeginMutation([
			...movable.map(item => item.uri),
			...movable.map(item => vscode.Uri.joinPath(target.uri, item.name)),
			target.uri,
		], webview)) {
			return;
		}
		let results: Array<string | undefined>;
		try {
			results = await utils.mapConcurrent(
				movable,
				operationLimit,
				async (item) => {
					const destination = vscode.Uri.joinPath(target.uri, item.name);
					this.expectWatcherChange(item.uri, item.kind === "folder", "delete");
					// Only the destination folder's own create is ours; external
					// creates below it should still trigger a refresh.
					this.expectWatcherChange(destination, item.kind === "folder", "create", false);
					try {
						const moved = useFastPath && (await fastRename(item.uri, destination));
						if (!moved) {
							await vscode.workspace.fs.rename(item.uri, destination, { overwrite: false });
						}
						return undefined;
					} catch (error) {
						return `${item.name}: ${error instanceof Error ? error.message : String(error)}`;
					}
				},
			);
		} finally {
			this.endMutation();
		}
		const errors = results.filter((message): message is string => typeof message === "string");

		reporter.sendTelemetryEvent(telemetryEvent, {}, {
			"itemCount": movable.length,
			"folderCount": movable.filter(item => item.kind === "folder").length,
			"imageCount": movable.filter(item => item.kind === "image").length,
			"fileCount": movable.filter(item => item.kind === "file").length,
			"errorCount": errors.length,
		});
		await this.refresh(webview, true);
		// Retry once if the operation's rescan failed (our watcher events were
		// suppressed, so nothing else would rescan).
		if (this.containsAnyItem(itemIds)) { this.scheduleRefresh(); }
		if (errors.length > 0) {
			vscode.window.showErrorMessage(
				t('gallery.error.failedToMove', errors.length, errors.join("; "))
			);
		}
	}

	/** Resolve ids from the displayed listings to clipboard entries with stable URIs. */
	private resolveClipboardItems(ids: unknown[]): TClipboardItem[] {
		const idSet = new Set(ids.filter((id): id is string => typeof id === "string"));
		const items: TClipboardItem[] = [];
		const seen = new Set<string>();
		const addImage = (image: TImage) => {
			if (!idSet.has(image.id) || seen.has(image.id)) { return; }
			seen.add(image.id);
			items.push({
				id: image.id,
				name: image.name,
				kind: image.isImage ? "image" : "file",
				uri: image.uri,
			});
		};
		const addFolder = (folder: { id: string, name: string, uri: vscode.Uri }) => {
			if (!idSet.has(folder.id) || seen.has(folder.id)) { return; }
			seen.add(folder.id);
			items.push({ id: folder.id, name: folder.name, kind: "folder", uri: folder.uri });
		};

		// Search both listings. The active mode comes first so its entry kind
		// wins, and the other mode is a fallback for a view switch that has
		// changed this.viewMode before the listings were rescanned (the webview
		// still shows and selects items from the old mode). Ids are URI hashes,
		// so the same entry is deduped by `seen`.
		if (this.viewMode === "recursive") {
			for (const image of this.recursiveGroups.flatMap(group => group.images)) { addImage(image); }
			// Group headers are folder entries; selecting one cuts/copies the folder.
			for (const group of this.recursiveGroups) { addFolder(group); }
			for (const image of this.contents?.images ?? []) { addImage(image); }
			for (const folder of this.contents?.subfolders ?? []) { addFolder(folder); }
		} else {
			for (const image of this.contents?.images ?? []) { addImage(image); }
			for (const folder of this.contents?.subfolders ?? []) { addFolder(folder); }
			for (const image of this.recursiveGroups.flatMap(group => group.images)) { addImage(image); }
			for (const group of this.recursiveGroups) { addFolder(group); }
		}
		return items;
	}

	/**
	 * Whether a clipboard source still exists. Only a FileNotFound error removes
	 * an entry; permission/connection errors keep it so the paste can report it.
	 */
	private async clipboardSourceExists(uri: vscode.Uri, preferFast: boolean) {
		if (preferFast) {
			const stat = await fastStat(uri);
			if (stat) { return true; }
		}
		try {
			await vscode.workspace.fs.stat(uri);
			return true;
		} catch (error) {
			return !GalleryWebview.isFileNotFound(error);
		}
	}

	/**
	 * Queue a debounced existence check for clipboard entries under a watcher-
	 * reported deleted URI. The delay avoids pruning on atomic saves, which
	 * report delete/create pairs; each new delete restarts the window so a
	 * late event in a burst still gets the full delay.
	 */
	private scheduleClipboardPrune(deletedUri: vscode.Uri) {
		if (this.disposed) { return; }
		const state = panelClipboard.get(this);
		if (!state || !state.items.some(item => utils.isEqualOrParentUri(item.uri, deletedUri))) {
			return;
		}
		this.pendingClipboardDeleteUris.set(GalleryWebview.watcherUriKey(deletedUri), deletedUri);
		this.rearmClipboardPrune(true);
	}

	/**
	 * Start the prune timer unless one is already running or a paste is in
	 * flight. The paste-end listener calls this again, so pruning never
	 * races a paste or spins while it waits.
	 */
	private rearmClipboardPrune(restart = false) {
		if (this.disposed) { return; }
		if (restart) { this.clipboardPruneRestartPending = true; }
		if (panelClipboard.isPasting()) { return; }
		if (this.pendingClipboardDeleteUris.size === 0) {
			this.clipboardPruneRestartPending = false;
			return;
		}
		const shouldRestart = restart || this.clipboardPruneRestartPending;
		this.clipboardPruneRestartPending = false;
		if (shouldRestart && this.clipboardPruneTimer !== undefined) {
			clearTimeout(this.clipboardPruneTimer);
			this.clipboardPruneTimer = undefined;
		}
		if (this.clipboardPruneTimer !== undefined) { return; }
		const run = () => {
			this.clipboardPruneTimer = undefined;
			if (this.disposed || panelClipboard.isPasting()) { return; }
			if (this.pendingClipboardDeleteUris.size === 0) { return; }
			const uris = [...this.pendingClipboardDeleteUris.values()];
			this.pendingClipboardDeleteUris.clear();
			void this.pruneDeletedClipboardSources(uris);
		};
		this.clipboardPruneTimer = setTimeout(run, CLIPBOARD_PRUNE_DELAY_MS);
	}

	/** Re-queue deleted URIs whose checks were interrupted by an active paste. */
	private requeueClipboardDeletes(deletedUris: readonly vscode.Uri[]) {
		if (this.disposed) { return; }
		for (const uri of deletedUris) {
			this.pendingClipboardDeleteUris.set(GalleryWebview.watcherUriKey(uri), uri);
		}
		this.rearmClipboardPrune();
	}

	/** Drop clipboard entries whose source URIs no longer exist and notify every panel. */
	private async pruneDeletedClipboardSources(deletedUris: readonly vscode.Uri[]) {
		if (this.disposed) { return; }
		const state = panelClipboard.get(this);
		if (!state) { return; }
		const candidates = state.items.filter(item =>
			deletedUris.some(uri => utils.isEqualOrParentUri(item.uri, uri)));
		if (candidates.length === 0) { return; }
		const checks = await utils.mapConcurrent(candidates, 8, async item => ({
			item,
			exists: await this.clipboardSourceExists(item.uri, false),
		}));
		if (this.disposed) { return; }
		if (panelClipboard.isPasting()) {
			// Do not race the active paste's own clipboard cleanup; check again
			// after it finishes instead of dropping the queued deletions.
			this.requeueClipboardDeletes(deletedUris);
			return;
		}
		const missingIds = new Set(
			checks.filter(check => !check.exists).map(check => check.item.id));
		if (missingIds.size === 0) { return; }
		// Re-read: another panel may have replaced the clipboard while statting.
		// Only apply results to the exact state they were computed for; a new
		// Cut/Copy of the same path may legitimately reuse the same item id.
		const latest = panelClipboard.get(this);
		if (!latest || latest !== state) { return; }
		const remaining = latest.items.filter(item => !missingIds.has(item.id));
		if (remaining.length === latest.items.length) { return; }
		const nextState = remaining.length > 0
			? { items: remaining, isCut: latest.isCut }
			: undefined;
		panelClipboard.noteClipboardShrunk(latest, nextState);
		panelClipboard.set(this, nextState);
	}

	private postClipboardState(webview: vscode.Webview) {
		if (this.disposed) { return; }
		webview.postMessage(clipboardStateMessage(panelClipboard.get(this)));
	}

	private postPasteState(webview: vscode.Webview, busy = panelClipboard.isPasting()) {
		if (this.disposed) { return; }
		webview.postMessage({ command: "POST.gallery.pasteState", busy });
	}

	/** Re-post this panel's clipboard after a shared change from another panel. */
	private syncClipboardState() {
		if (this.disposed || !this.panel) { return; }
		this.postClipboardState(this.panel.webview);
	}

	private setClipboard(ids: unknown[], isCut: boolean, webview: vscode.Webview) {
		const items = this.resolveClipboardItems(ids);
		if (items.length === 0) {
			// The webview sets its clipboard count optimistically; sync it back
			// to the extension's real state when nothing could be resolved.
			this.postClipboardState(webview);
			this.postError(webview);
			return;
		}
		// The recursive root group bar represents the open gallery root itself.
		// Cut/Copy would let another tab paste it outside this folder (moving or
		// duplicating the whole root), so refuse it like Delete/Rename.
		if (GalleryWebview.includesRootFolder(items, this.rootUri)) {
			vscode.window.showErrorMessage(t('gallery.error.cannotCutOrCopyRoot'));
			this.postClipboardState(webview);
			this.postError(webview);
			return;
		}
		// Notifies this panel, and every panel when the clipboard is shared.
		// A user Cut/Copy replaces any earlier paste-consumption record.
		panelClipboard.clearConsumed();
		panelClipboard.set(this, { items, isCut });

		const folderCount = items.filter(item => item.kind === "folder").length;
		reporter.sendTelemetryEvent(
			isCut ? "gallery.messageListener.cutItems" : "gallery.messageListener.copyItems",
			{},
			{
				"itemCount": items.length,
				"folderCount": folderCount,
				"fileCount": items.length - folderCount,
			},
		);
		vscode.window.setStatusBarMessage(
			isCut
				? t(items.length === 1 ? 'gallery.status.cutOne' : 'gallery.status.cutOther', items.length)
				: t(items.length === 1 ? 'gallery.status.copiedOne' : 'gallery.status.copiedOther', items.length),
			3000,
		);
	}

	private resolvePasteTarget(targetFolderId: unknown) {
		if (typeof targetFolderId !== "string") { return this.rootUri; }
		const group = this.recursiveGroups.find(candidate => candidate.id === targetFolderId);
		if (group) { return group.uri; }
		return this.contents?.subfolders.find(folder => folder.id === targetFolderId)?.uri;
	}

	private async pasteClipboard(
		targetFolderId: unknown,
		webview: vscode.Webview,
		clipboard: TClipboardState | undefined,
	) {
		if (!clipboard || clipboard.items.length === 0) {
			this.postError(webview);
			return;
		}
		// One paste at a time across every gallery panel: concurrent pastes
		// from two tabs sharing the clipboard would race on the same sources
		// and could leave successfully moved items in the cut clipboard.
		if (!panelClipboard.tryBeginPaste(this, clipboard.items)) {
			vscode.window.showInformationMessage(t(panelClipboard.isPastingFromDetached()
				? 'gallery.info.pasteInBackground'
				: 'gallery.info.pasteInProgress'));
			this.postError(webview);
			return;
		}
		try {
			// A paste that waited for a navigation must not re-run a cut snapshot
			// that an earlier paste already consumed. Only a paste that actually
			// shrank the clipboard counts; a prune or a new subset Cut does not.
			if (clipboardConsumedByPaste(
				panelClipboard.get(this),
				clipboard,
				panelClipboard.consumedPastes(),
			)) {
				this.postError(webview);
				return;
			}
			const target = this.resolvePasteTarget(targetFolderId);
			if (!target) {
				vscode.window.showErrorMessage(t('gallery.error.targetGone'));
				this.postError(webview);
				return;
			}
			panelClipboard.setPasteTarget(this, target);
			// Refuse a deleted or non-folder target first: workspace.fs.rename and
			// copy create missing parent folders, so pasting into a missing gallery
			// root would silently resurrect the deleted folder.
			let targetType = vscode.FileType.Unknown;
			try {
				targetType = (await vscode.workspace.fs.stat(target)).type;
			} catch (error) {
				if (GalleryWebview.isFileNotFound(error)) {
					vscode.window.showErrorMessage(t('gallery.error.targetGone'));
				} else {
					this.showError(error);
				}
				this.postError(webview);
				return;
			}
			if ((targetType & vscode.FileType.Directory) === 0) {
				vscode.window.showErrorMessage(t('gallery.error.targetGone'));
				this.postError(webview);
				return;
			}
			const pasteUris = [...clipboard.items.map(item => item.uri), target];
			// Deletion/move/rename can already be running in another tab; do not
			// start reading or writing the same tree underneath it.
			if (await this.rejectIfMutationOverlap(pasteUris, webview)) { return; }
			const isCut = clipboard.isCut;
			let activeClipboard = clipboard;
			const destinations = new Set<string>();
			const operationLimit = this.getFileOperationConcurrency(
				[...clipboard.items.map(item => item.uri), target],
				false,
			);
			// Bound the preflight like the operations themselves: a large
			// multi-selection must not issue one stat round-trip at a time.
			// For large batches one directory read replaces the whole stat wave.
			// The fast-path probe is independent, so it shares this wave.
			const [existingNames, useFastPath] = await Promise.all([
				this.getNameSnapshot(target, clipboard.items.length, operationLimit),
				this.canUseFastOperations(target),
			]);
			// Resolve symlinks/junctions once so an aliased target or source cannot
			// bypass the inside-source check that lexical URI comparison misses.
			const canonicalTarget = useFastPath
				? (await fastRealpath(target)) ?? target
				: target;
			const checks = await utils.mapConcurrent(
				clipboard.items,
				operationLimit,
				async item => {
					// Drop stale entries (deleted/renamed in another tab while no
					// watcher was observing them) before conflict checks can block.
					if (!(await this.clipboardSourceExists(item.uri, useFastPath))) {
						return { missing: item };
					}
					const canonicalSource = useFastPath
						? await fastRealpath(item.uri)
						: undefined;
					// Cutting into the folder that already holds the item is a
					// no-op, not a name conflict (e.g. two tabs on one folder).
					const parent = utils.getParentUri(item.uri);
					if (isCut && parent && utils.isSameFolderUri(parent, target)) {
						return { skipped: item };
					}
					if (isCut && parent && useFastPath) {
						// Resolve the entry's own parent, not the item: a symlink
						// entry is moved as a link, even if its target lives in the
						// destination folder.
						const canonicalParent = await fastRealpath(parent);
						if (canonicalParent
							&& utils.isSameFolderUri(canonicalParent, canonicalTarget)) {
							return { skipped: item };
						}
					}
					// Copying/moving a folder into itself or one of its
					// descendants would recurse forever or destroy the source.
					if (utils.isEqualOrParentUri(target, item.uri)
						|| (canonicalSource
							&& utils.isEqualOrParentUri(canonicalTarget, canonicalSource))) {
						return { conflict: t('gallery.conflict.insideSource', item.name) };
					}
					const destination = vscode.Uri.joinPath(target, item.name);
					// Compare decoded names using the target's file-system rules:
					// lowercasing percent-encoded URI text misses Unicode case
					// folding (Ü/ü), letting concurrent renames overwrite each other.
					const key = utils.fileNameKey(target, item.name);
					if (destinations.has(key)) {
						return { conflict: t('gallery.conflict.duplicateName', item.name) };
					}
					destinations.add(key);
					if (existingNames) {
						return existingNames.names.has(existingNames.key(item.name))
							? { conflict: item.name }
							: { item, destination };
					}
					try {
						await vscode.workspace.fs.stat(destination);
						return { conflict: item.name };
					} catch {
						return { item, destination };
					}
				},
			);
			const missingItems = checks
				.filter((check): check is { missing: TClipboardItem } => "missing" in check)
				.map(check => check.missing);
			if (missingItems.length > 0) {
				const missingIds = new Set(missingItems.map(item => item.id));
				const activeItems = clipboard.items.filter(item => !missingIds.has(item.id));
				activeClipboard = { items: activeItems, isCut };
				// Only rewrite the current clipboard when it is still the one this
				// paste started from; a Cut/Copy that replaced it during a
				// navigation wait must not be overwritten by this cleanup.
				const currentState = panelClipboard.get(this);
				if (currentState && clipboardMatches(currentState, clipboard)) {
					const nextState = activeItems.length > 0 ? activeClipboard : undefined;
					panelClipboard.noteClipboardShrunk(currentState, nextState);
					panelClipboard.set(this, nextState);
				}
				vscode.window.showInformationMessage(
					t('gallery.info.clipboardItemsGone', missingItems.length)
				);
				if (activeItems.length === 0) {
					this.postError(webview);
					return;
				}
			}
			const conflicts = checks
				.filter((check): check is { conflict: string } => "conflict" in check)
				.map(check => check.conflict);
			const skippedItems = checks
				.filter((check): check is { skipped: TClipboardItem } => "skipped" in check)
				.map(check => check.skipped);
			const usable = checks
				.filter((check): check is { item: TClipboardItem, destination: vscode.Uri } =>
					"item" in check)
				.map(check => ({ item: check.item, destination: check.destination }));

			if (conflicts.length > 0) {
				vscode.window.showErrorMessage(
					t('gallery.error.pasteConflict', utils.getUriName(target), conflicts.join(", "))
				);
				this.postError(webview);
				return;
			}
			if (usable.length === 0) {
				if (skippedItems.length > 0) {
					// Every remaining item already lives in the target folder.
					vscode.window.showInformationMessage(
						t(activeClipboard.items.length === 1
							? 'gallery.info.alreadyInTarget.one'
							: 'gallery.info.alreadyInTarget.other', utils.getUriName(target))
					);
					if (isCut && clipboardMatches(panelClipboard.get(this), activeClipboard)) {
						panelClipboard.set(this, undefined);
						panelClipboard.markPasteConsumed(activeClipboard, undefined);
						panelClipboard.markPasteConsumed(clipboard, undefined);
					}
				}
				this.postError(webview);
				return;
			}
			// Preflight can be slow (many stats); another tab may have started a
			// delete/move/rename on this tree while it ran.
			if (await this.rejectIfMutationOverlap(pasteUris, webview)) { return; }

			const results = await utils.mapConcurrent(
				usable,
				operationLimit,
				async ({ item, destination }) => {
					try {
						if (isCut) {
							this.expectWatcherChange(item.uri, item.kind === "folder", "delete");
							this.expectWatcherChange(destination, item.kind === "folder", "create", false);
							const moved = useFastPath && (await fastRename(item.uri, destination));
							if (!moved) {
								await vscode.workspace.fs.rename(item.uri, destination, { overwrite: false });
							}
						} else {
							// A folder copy creates descendants; suppress their watcher
							// creates too, then refresh explicitly.
							this.expectWatcherChange(
								destination,
								item.kind === "folder",
								"create",
								item.kind === "folder",
							);
							const copied = useFastPath && item.kind !== "folder"
								&& (await fastCopyFile(item.uri, destination));
							if (!copied) {
								await vscode.workspace.fs.copy(item.uri, destination, { overwrite: false });
							}
						}
						return undefined;
					} catch (error) {
						return `${item.name}: ${error instanceof Error ? error.message : String(error)}`;
					}
				},
			);
			const errors = results.filter((message): message is string => typeof message === "string");

			// Compare contents by id/URI, not object identity or position: a Cut
			// that re-selected the same items while this paste waited creates a
			// new clipboard object, and re-sorting can change the resolved
			// order. Either way those source URIs were just moved, so the
			// clipboard must be cleared.
			const clipboardStillMatches = clipboardMatches(
				panelClipboard.get(this),
				activeClipboard,
			);
			if (isCut && clipboardStillMatches) {
				// Keep only items that failed, so the user can retry the paste.
				const failedItems = usable
					.filter((_, index) => typeof results[index] === "string")
					.map(entry => entry.item);
				const remainingClipboard: TClipboardState | undefined = failedItems.length > 0
					? { items: failedItems, isCut: true }
					: undefined;
				// Notifies every panel when the clipboard is shared, so another
				// tab's Cut dimming clears as soon as this paste succeeds.
				panelClipboard.set(this, remainingClipboard);
				// Record both the snapshot the user pressed Paste on and the
				// missing-trimmed snapshot actually pasted, so a paste waiting
				// on either one is recognized as already consumed.
				panelClipboard.markPasteConsumed(activeClipboard, remainingClipboard);
				panelClipboard.markPasteConsumed(clipboard, remainingClipboard);
			}

			// File work is done: release the guard before the (possibly slow)
			// rescan so other tabs can paste and prune can resume. The finally
			// below keeps the guard released on every early return.
			panelClipboard.endPaste(this);

			const refreshed = await this.refresh(webview, true);
			// Our own watcher events were suppressed. If the rescan failed, retry
			// once so pasted items do not stay invisible until a manual refresh.
			// This also covers cross-tab cuts, whose source IDs are not in the
			// target listing and therefore cannot be checked for presence here.
			if (!refreshed) { this.scheduleRefresh(); }
			reporter.sendTelemetryEvent("gallery.messageListener.pasteItems", {
				"isCut": isCut.toString(),
			}, {
				"itemCount": activeClipboard.items.length,
				"errorCount": errors.length,
			});
			if (errors.length > 0) {
				vscode.window.showErrorMessage(isCut
					? t('gallery.error.failedToPasteMove', errors.length, errors.join("; "))
					: t('gallery.error.failedToPasteCopy', errors.length, errors.join("; ")));
			} else {
				vscode.window.setStatusBarMessage(isCut
					? t(usable.length === 1 ? 'gallery.status.movedOne' : 'gallery.status.movedOther', usable.length)
					: t(usable.length === 1 ? 'gallery.status.copiedOne' : 'gallery.status.copiedOther', usable.length),
				3000,
				);
			}
		} finally {
			panelClipboard.endPaste(this);
		}
	}

	/** Select the item in VS Code's built-in Explorer. */
	private async revealItem(itemId: unknown, webview: vscode.Webview) {
		if (typeof itemId !== "string") {
			this.postError(webview);
			return;
		}
		const item = this.itemById.get(itemId) ?? this.groupById.get(itemId)?.group;
		if (!item) {
			this.postError(webview);
			return;
		}
		if (!vscode.workspace.getWorkspaceFolder(item.uri)) {
			// The gallery can browse above the workspace; the built-in Explorer
			// only shows workspace contents.
			void vscode.window.showInformationMessage(
				t('gallery.info.outsideWorkspace')
			);
			return;
		}
		try {
			await vscode.commands.executeCommand("revealInExplorer", item.uri);
			reporter.sendTelemetryEvent("gallery.messageListener.revealItem");
		} catch (error) {
			this.showError(error);
			this.postError(webview);
		}
	}

	/**
	 * Resolve ids against the view the webview is currently showing.
	 * itemById/groupById are rebuilt whenever a view is posted, so a Copy Path
	 * during a grid <-> recursive rescan still resolves the old (displayed)
	 * listing even though this.viewMode already points at the new mode.
	 */
	private resolveDisplayedItems(ids: unknown[]): TItem[] {
		const items: TItem[] = [];
		const seen = new Set<string>();
		for (const id of ids) {
			if (typeof id !== "string" || seen.has(id)) { continue; }
			seen.add(id);
			const item = this.itemById.get(id);
			if (item) {
				items.push({
					id,
					kind: "isImage" in item ? (item.isImage ? "image" : "file") : "folder",
					name: item.name,
					uri: item.uri,
				});
				continue;
			}
			const group = this.groupById.get(id)?.group;
			if (group) {
				items.push({ id, kind: "folder", name: group.name, uri: group.uri });
			}
		}
		return items;
	}

	/**
	 * Copy absolute or root-relative native paths to the system clipboard.
	 * Multi-selections copy one path per line, in the view order the webview
	 * sent.
	 */
	private async copyPaths(ids: unknown[], relative: boolean) {
		const items = this.resolveDisplayedItems(ids);
		if (items.length === 0) {
			// Do not postError here: it would clear the loading state of a
			// rescan that happens to be in flight.
			vscode.window.setStatusBarMessage(t('gallery.status.selectionGone'), 3000);
			return;
		}

		const paths = items.map(item => relative
			? utils.getRelativePath(this.rootUri, item.uri)
			: utils.getAbsolutePath(item.uri));
		try {
			await vscode.env.clipboard.writeText(paths.join("\n"));
		} catch (error) {
			this.showError(error);
			return;
		}

		const folderCount = items.filter(item => item.kind === "folder").length;
		reporter.sendTelemetryEvent("gallery.messageListener.copyPaths", {
			"relative": relative.toString(),
		}, {
			"itemCount": items.length,
			"folderCount": folderCount,
			"fileCount": items.length - folderCount,
		});
		vscode.window.setStatusBarMessage(
			items.length === 1
				? t(relative ? 'gallery.status.copiedRelativePath' : 'gallery.status.copiedPath')
				: t(relative
					? 'gallery.status.copiedRelativePaths'
					: 'gallery.status.copiedPaths', items.length),
			3000,
		);
	}

	/** Create a folder in the current root or inside the right-clicked folder. */
	private async createFolder(parentFolderId: unknown, webview: vscode.Webview) {
		let parentUri = this.rootUri;
		if (typeof parentFolderId === "string") {
			// The webview's DOM may still show the previous view while a
			// grid<->recursive scan is running, so search both tables instead of
			// trusting the already-switched this.viewMode.
			const folder = this.recursiveGroups.find(group => group.id === parentFolderId)
				?? this.contents?.subfolders.find(subfolder => subfolder.id === parentFolderId);
			if (!folder) {
				vscode.window.showErrorMessage(t('gallery.error.targetGoneRefresh'));
				this.postError(webview);
				return;
			}
			parentUri = folder.uri;
		}

		let suggestedName = await this.findAvailableFolderName(parentUri, t('gallery.suggest.newFolder'));
		const parentIsRoot = parentUri.toString() === this.rootUri.toString();
		const parentName = utils.getUriName(parentUri);
		const windowsRules = utils.isWindowsFileUri(parentUri);
		const prompt = parentIsRoot
			? t('gallery.input.newFolderName')
			: t('gallery.input.newFolderNameIn', parentName);
		while (true) {
			const value = await vscode.window.showInputBox({
				prompt,
				value: suggestedName,
				valueSelection: [0, suggestedName.length],
				validateInput: (input) => utils.validateFolderName(input, windowsRules),
			});
			if (value === undefined) {
				reporter.sendTelemetryEvent("gallery.messageListener.createFolder", {
					"confirmed": "false",
				});
				this.postError(webview);
				return;
			}

			const name = value.trim();
			const target = vscode.Uri.joinPath(parentUri, name);
			// The prompt may stay open while another tab starts a paste into
			// (or out of) this folder. Check the new folder's own path so
			// creating a sibling in an ancestor folder is not blocked.
			const overlapUris = [target];
			if (await this.canUseFastOperations(parentUri)) {
				const canonicalParent = await fastRealpath(parentUri);
				if (canonicalParent) {
					overlapUris.push(vscode.Uri.joinPath(canonicalParent, name));
				}
			}
			if (await this.rejectIfPasteOverlap(
				overlapUris.map(uri => ({ uri })), webview,
			)) {
				return;
			}
			try {
				await vscode.workspace.fs.stat(target);
			} catch {
				// destination is free; create it
				try {
					// Suppress the watcher's create event for our own new folder;
					// the explicit refresh below already covers it.
					this.expectWatcherChange(target, true, "create", false);
					if (!this.tryBeginMutation([parentUri, target], webview)) { return; }
					try {
						await vscode.workspace.fs.createDirectory(target);
					} finally {
						this.endMutation();
					}
					reporter.sendTelemetryEvent("gallery.messageListener.createFolder", {
						"confirmed": "true",
						"created": "true",
					});
					await this.refresh(webview);
					if (this.viewMode === "recursive" && !readRecursiveShowEmptyFolders()) {
						vscode.window.showInformationMessage(parentIsRoot
							? t('gallery.info.createdFolderRoot', name)
							: t('gallery.info.createdFolderInRecursive', name, parentName)
						);
					} else if (!parentIsRoot) {
						// The new folder is inside the right-clicked sub-folder, so
						// the current listing does not change; acknowledge it.
						vscode.window.showInformationMessage(
							t('gallery.info.createdFolderIn', name, parentName)
						);
					}
				} catch (error) {
					reporter.sendTelemetryEvent("gallery.messageListener.createFolder", {
						"confirmed": "true",
						"created": "false",
					});
					this.showError(error);
					this.postError(webview);
				}
				return;
			}

			// Name is taken: tell the user and ask again with the same name.
			suggestedName = name;
			await vscode.window.showErrorMessage(t('gallery.error.nameExists', name));
		}
	}

	/** Rename a file or folder (including a recursive group header) in place. */
	private async renameItem(itemId: unknown, webview: vscode.Webview) {
		if (this.disposed) { return; }
		const item = typeof itemId === "string"
			? this.itemById.get(itemId) ?? this.groupById.get(itemId)?.group
			: undefined;
		if (!item) {
			vscode.window.showErrorMessage(t('gallery.error.itemGoneRefresh'));
			this.postError(webview);
			return;
		}
		// Two-way containment = same folder (URI strings can differ in drive
		// letter case between the workspace root and findFiles results).
		if (utils.isSameFolderUri(item.uri, this.rootUri)) {
			vscode.window.showErrorMessage(t('gallery.error.cannotRenameRoot'));
			this.postError(webview);
			return;
		}
		if (await this.rejectIfPasteOverlap([item], webview)) { return; }

		const parentUri = utils.getParentUri(item.uri);
		if (!parentUri) { this.postError(webview); return; }
		const isFolder = !("isImage" in item);
		const name = item.name;
		const windowsRules = utils.isWindowsFileUri(parentUri);
		// Like Explorer, preselect the stem of a file name but the whole folder name.
		const dotIndex = name.lastIndexOf('.');
		const extensionStart = isFolder || dotIndex <= 0 ? name.length : dotIndex;
		const prompt = isFolder
			? t('gallery.input.renameFolder', name)
			: t('gallery.input.renameFile', name);
		let suggestedName = name;

		while (!this.disposed) {
			const value = await vscode.window.showInputBox({
				prompt,
				value: suggestedName,
				valueSelection: [0, suggestedName === name ? extensionStart : suggestedName.length],
				validateInput: (input) => utils.validateFolderName(input, windowsRules),
			});
			if (value === undefined) {
				reporter.sendTelemetryEvent("gallery.messageListener.renameItem", {
					"confirmed": "false",
					"isFolder": isFolder.toString(),
				});
				this.postError(webview);
				return;
			}

			const newName = value.trim();
			if (newName === name) { this.postError(webview); return; }
			// The rename prompt may stay open while another tab starts a paste.
			if (await this.rejectIfPasteOverlap([item], webview)) { return; }

			const destination = vscode.Uri.joinPath(parentUri, newName);
			// A case-only rename targets the same entry; stat() would report the
			// source as an existing conflict, so compare names instead.
			const caseOnly = utils.fileNameKey(parentUri, newName)
				=== utils.fileNameKey(parentUri, name);
			let useFastPath = false;
			if (!caseOnly) {
				// The probe is independent of the destination check, so run both
				// in one wave; a case-only rename never uses the probe.
				const [exists, fast] = await Promise.all([
					vscode.workspace.fs.stat(destination).then(() => true, () => false),
					this.canUseFastOperations(parentUri),
				]);
				if (exists) {
					// Never overwrite: ask again with the conflicting name kept.
					suggestedName = newName;
					await vscode.window.showErrorMessage(t('gallery.error.nameExists', newName));
					continue;
				}
				useFastPath = fast;
			}

			this.expectWatcherChange(item.uri, isFolder, "delete");
			this.expectWatcherChange(destination, isFolder, "create", false);
			if (!this.tryBeginMutation([item.uri, destination], webview)) { return; }
			try {
				const renamed = caseOnly
					? await fastCaseRename(item.uri, destination)
					: useFastPath && await fastRename(item.uri, destination);
				if (!renamed) {
					await vscode.workspace.fs.rename(item.uri, destination, { overwrite: false });
				}
			} catch (error) {
				reporter.sendTelemetryEvent("gallery.messageListener.renameItem", {
					"confirmed": "true",
					"isFolder": isFolder.toString(),
				});
				this.showError(error);
				this.postError(webview);
				return;
			} finally {
				this.endMutation();
			}

			reporter.sendTelemetryEvent("gallery.messageListener.renameItem", {
				"confirmed": "true",
				"isFolder": isFolder.toString(),
			});
			await this.refresh(webview, true);
			// The id is a URI hash, so it changes with the name; select the new one.
			if (!this.disposed) {
				webview.postMessage({
					command: "POST.gallery.selectItem",
					itemId: utils.itemId(destination),
				});
			}
			return;
		}
	}

	/** Suggest "New Folder", "New Folder 2", ... until a free name is found. */
	private async findAvailableFolderName(parentUri: vscode.Uri, base: string) {
		for (let index = 0; index < 100; index++) {
			const name = index === 0 ? base : `${base} ${index + 1}`;
			try {
				await vscode.workspace.fs.stat(vscode.Uri.joinPath(parentUri, name));
			} catch {
				return name;
			}
		}
		return base;
	}

	/**
	 * Stat a root whose scan was empty: a missing folder aborts, but provider
	 * errors (NoPermissions / Unavailable / Unknown) do not prove absence and
	 * must not veto an already successful empty scan.
	 */
	private static async throwIfRootMissing(uri: vscode.Uri) {
		try {
			await vscode.workspace.fs.stat(uri);
		} catch (error) {
			if (GalleryWebview.isFileNotFound(error)) { throw error; }
		}
	}

	/** Whether the current root itself is gone; other stat errors count as existing. */
	private async isCurrentRootMissing() {
		try {
			await vscode.workspace.fs.stat(this.rootUri);
			return false;
		} catch (error) {
			return GalleryWebview.isFileNotFound(error);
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
		this.postView(webview);
	}

	/**
	 * Replace the listing when the root folder itself was deleted. Keeping the
	 * old contents would leave placeholder images and file names on screen even
	 * though their HTML and metadata requests can no longer be fulfilled.
	 */
	private setMissingRoot(webview: vscode.Webview, generation: number) {
		if (this.disposed || generation !== this.contentGeneration) { return; }
		this.rootMissing = true;
		this.contents = utils.createFolderStub(this.rootUri);
		this.recursiveGroups = [];
		this.contentsGeneration = generation;
		this.pendingStatIds.clear();
		this.clearFolderCounts();
		this.statsRun = undefined;
		this.statsProbe = undefined;
		this.postView(webview);
	}

	/** Settle a pending go-to-path request when its navigation is superseded/failed. */
	private finishPathRequest(webview: vscode.Webview, pathRequestId?: number) {
		if (pathRequestId === undefined) { return; }
		this.postError(webview, pathRequestId);
	}

	/**
	 * Tell the webview to clear its loading state (used when a navigation target
	 * vanished or an operation stopped without new content). `pathRequestId`
	 * lets the path box settle only the request it actually sent.
	 */
	private postError(webview: vscode.Webview, pathRequestId?: number) {
		if (this.disposed) { return; }
		webview.postMessage({
			command: "POST.gallery.responseError",
			generation: this.contentGeneration,
			pathRequestId,
		});
	}

	/** FileSystemError codes survive the extension-host boundary as plain codes. */
	private static isFileNotFound(error: unknown) {
		if (typeof error !== "object" || error === null) { return false; }
		const code = (error as { code?: unknown }).code;
		// FileSystemError.FileNotFound exposes "FileNotFound"; some hosts
		// surface the underlying provider code "EntryNotFound".
		return code === "FileNotFound" || code === "EntryNotFound";
	}

	private showError(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		vscode.window.showErrorMessage(t('gallery.error.generic', message));
	}

	private dispose() {
		this.disposed = true;
		livePanels.delete(this);
		this.changedUris.clear();
		this.knownMtimes.clear();
		this.pendingStatIds.clear();
		this.clearFolderCounts();
		this.itemById.clear();
		this.groupById.clear();
		panelClipboard.detach(this);
		if (this.clipboardPruneTimer !== undefined) {
			clearTimeout(this.clipboardPruneTimer);
			this.clipboardPruneTimer = undefined;
		}
		this.pendingClipboardDeleteUris.clear();
		this.clipboardPruneRestartPending = false;
		this.expectedWatcherUris.clear();
		this.expectedWatcherFolders.clear();
		this.dirtyWatcherUris.clear();
		this.statsProbe = undefined;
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
