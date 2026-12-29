const vscode = acquireVsCodeApi();

/* ------------------------------ localization ------------------------------ */

// The extension injects the active message table into the page (HTMLProvider);
// webviews cannot import src/i18n.ts directly.
const I18N = window.__FEXP_I18N__ || {};
const FEXP_LOCALE = window.__FEXP_LOCALE__ || "en-US";
const IS_ZH = FEXP_LOCALE.toLowerCase().startsWith("zh");
const LIST_SEPARATOR = IS_ZH ? "、" : ", ";

/** Compare displayed folder paths; a trailing slash is ignored. */
function sameDisplayedFolderPath(left, right) {
	if (typeof left !== "string" || typeof right !== "string") { return false; }
	const a = left.replace(/[\\/]+$/, "").toLowerCase();
	const b = right.replace(/[\\/]+$/, "").toLowerCase();
	return a === b;
}

function tr(key, ...args) {
	let text = I18N[key];
	if (typeof text !== "string") { text = key; }
	if (args.length === 0) { return text; }
	return args.reduce(
		(message, value, index) => message.split(`{${index}}`).join(String(value)),
		text,
	);
}

/* ------------------------------ layout constants ------------------------------ */

// These must match src/gallery/style.css (grid-auto-rows, gap, padding, list row height).
const GRID_ROW_HEIGHT = 210;
const GRID_GAP = 10;
const GRID_PITCH = GRID_ROW_HEIGHT + GRID_GAP;
const GRID_PADDING = 10;
const GRID_MIN_CARD = 190;
const LIST_ROW_HEIGHT = 36;
const GROUP_BAR_HEIGHT = 34;
const GROUP_BORDER = 1;
const OVERSCAN_ROWS = 3;
const GROUP_OVERSCAN_PX = 400;
const ITEM_REQUEST_CHUNK = 400;
const ITEM_HTML_CACHE_LIMIT = 3000;
const ITEM_META_CACHE_LIMIT = 5000;
const GROUP_BAR_CACHE_LIMIT = 1000;
const TOOLBAR_HEIGHT = 52;
const LIST_HEADER_HEIGHT = 30;
const MISSING_FOLDER_TEXT = tr("webview.empty.missingFolder");

/* ------------------------------ state ------------------------------ */

/** Server-provided view model: ids only, counts, sort and search state. */
let gView = null;
/** Flat views: folder ids followed by file ids, in display order. */
let gFlatIds = [];
let gFolderSet = new Set();
let gImageSet = new Set();
/** Every id selectable in the current (filtered) view. */
let gVisibleIds = new Set();
/** Recursive view: group id -> { id, label, imageIds }. */
let gGroupById = new Map();
/** HTML caches are bounded and cleared whenever the view model changes. */
let gItemHtml = new Map();
let gItemMeta = new Map();
/** Folder id -> { folderCount, fileCount }, fetched lazily when its card is hovered. */
let gFolderCounts = new Map();
/** Folder ids whose hover count request is already in flight or answered. */
let gFolderCountRequests = new Set();
/** `${bucket}:${imageId}` -> generated thumbnail URL, valid for this view. */
let gThumbUrls = new Map();
/** Image ids already requested from the extension in this view. */
let gThumbRequested = new Set();
/** Image ids whose thumbnail could not be generated; use the original. */
let gThumbFailed = new Set();
let gGroupBarHtml = new Map();
let gPendingItemIds = new Set();
let gPendingGroupIds = new Set();
let gFailedItemIds = new Set();
/** Currently mounted item elements (a window, not the whole listing). */
let gRenderedItems = new Map();
/** Recursive view: group id -> { section, bar, grid, renderedIds }. */
let gRenderedGroups = new Map();
/** item id -> group id, so releasing an item also updates its group. */
let gRenderedItemGroup = new Map();
let gGroupLayoutCache = null;
let gModelOrderCache = null;
let gCollapseVersion = 0;

let gCollapsedGroups = new Set();
let gRoot = { name: "", path: "", displayPath: "", canGoUp: false };
let gSort = { valueName: "name", ascending: true };
let gViewMode = "grid";
let gGeneration = 0;
let gSelection = new Set();
let gAnchorId = null;
/** Last single selection id reported to the extension for the image viewer. */
let gNotifiedSelectionId = null;
let gDragIds = new Set();
let gMarquee = null;
let gSuppressClickUntil = 0;
let gPathEditing = false;
let gPathPending = false;
let gPathPendingId = 0;
let gPathRequestId = 0;
let gPathOriginal = "";
let gScanLoading = false;
let gOperationBusy = false;
/** A regenerate-thumbnails request is in flight until regenerateDone arrives. */
let gRegeneratingThumbnails = false;
/** A keyboard paste is waiting for/executing against the extension. */
let gPastePending = false;
/** Any gallery tab in this window (or another panel) is currently pasting. */
let gPasteActive = false;
let gContextMenuElement = null;
/** Snapshot of the open menu's Cut/Copy ids and Paste target. */
let gContextMenuTargets = null;
/** Re-evaluates the open context menu's disabled states. */
let gRefreshContextMenu = null;
let gSearchTimer = null;
let gSearchComposing = false;
let gRenderRaf = 0;
/** Extension-owned Cut/Copy clipboard (ids are only used for the dimmed cut state). */
let gClipboard = { count: 0, isCut: false };
let gCutIds = new Set();

/** Destructive local actions wait for a running operation or paste. */
function isLocalActionBusy() {
	return gOperationBusy || gPastePending;
}

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const galleryDateFormatter = new Intl.DateTimeFormat(FEXP_LOCALE, {
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
});

function formatGalleryDate(ms) {
	if (!ms) { return ""; }
	return galleryDateFormatter.format(new Date(ms));
}

function formatGallerySize(size) {
	if (!Number.isFinite(size) || size < 0) { return ""; }
	if (size < 1024) { return `${size} B`; }
	const units = ["KB", "MB", "GB", "TB", "PB"];
	let value = size / 1024;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
	return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function contentTopOf(element) {
	return element.getBoundingClientRect().top + window.scrollY;
}

/** CSS auto-fill uses the minimum column width when deciding the count. */
function gridColumnsForWidth(width) {
	const available = Math.max(0, width);
	return Math.max(1, Math.floor((available + GRID_GAP) / (GRID_MIN_CARD + GRID_GAP)));
}

function computeGridCols(element) {
	const style = getComputedStyle(element);
	const horizontalPadding = (parseFloat(style.paddingLeft) || 0)
		+ (parseFloat(style.paddingRight) || 0);
	return gridColumnsForWidth(element.clientWidth - horizontalPadding);
}

/** The recursive group grid is a child with its own 10px horizontal padding. */
function computeGroupCols(contentElement) {
	return gridColumnsForWidth(contentElement.clientWidth - GRID_PADDING * 2);
}

/** Keep an insertion-ordered cache bounded; currently mounted entries are kept. */
function trimCache(cache, limit, isActive) {
	let guard = cache.size + 1;
	while (cache.size > limit && guard-- > 0) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) { break; }
		if (isActive(oldest)) {
			const value = cache.get(oldest);
			cache.delete(oldest);
			cache.set(oldest, value);
			continue;
		}
		cache.delete(oldest);
	}
}

/* ------------------------------ context menu ------------------------------ */

function hideContextMenu() {
	gContextMenuTargets = null;
	gRefreshContextMenu = null;
	if (!gContextMenuElement) { return; }
	const element = gContextMenuElement;
	gContextMenuElement = null;
	element.remove();
}

function showContextMenu(x, y, items) {
	hideContextMenu();
	const menu = document.createElement("div");
	menu.className = "context-menu";
	menu.setAttribute("role", "menu");
	// Focusable as a fallback target when clicking the menu's own scrollbar or
	// padding, so the focusout handler does not treat that as leaving the menu.
	menu.tabIndex = -1;

	const entries = [];
	for (const item of items) {
		if (item.separator) {
			const separator = document.createElement("div");
			separator.className = "context-menu-separator";
			separator.setAttribute("role", "separator");
			menu.appendChild(separator);
			continue;
		}
		const button = document.createElement("button");
		button.type = "button";
		button.className = "context-menu-item";
		button.setAttribute("role", "menuitem");
		button.textContent = item.label;
		const isDisabled = () => (typeof item.getDisabled === "function"
			? item.getDisabled() === true
			: item.disabled === true);
		button.disabled = isDisabled();
		if (item.command) { button.dataset.menuCommand = item.command; }
		entries.push({ item, button, isDisabled });
		button.addEventListener("click", () => {
			// Re-evaluate on click: shared clipboard/busy state may have changed
			// since the menu was opened.
			if (isDisabled()) { return; }
			hideContextMenu();
			item.action();
		});
		menu.appendChild(button);
	}

	menu.addEventListener("keydown", event => {
		const buttons = [...menu.querySelectorAll(".context-menu-item:not(:disabled)")];
		const index = buttons.indexOf(document.activeElement);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			hideContextMenu();
			return;
		}
		const deleteKey = event.key === "Delete"
			|| (isMac && event.key === "Backspace" && !event.metaKey);
		if (deleteKey) {
			event.preventDefault();
			event.stopPropagation();
			const targets = gContextMenuTargets;
			hideContextMenu();
			if (!gOperationBusy && !gPastePending && targets && !targets.rootGroup
				&& targets.ids.length > 0) {
				EventListener.deleteItems(targets.ids);
			}
			return;
		}
		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (buttons.length > 0) { buttons[(index + 1) % buttons.length].focus(); }
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			if (buttons.length > 0) {
				buttons[index <= 0 ? buttons.length - 1 : index - 1].focus();
			}
		}
	});
	menu.addEventListener("focusout", event => {
		// Ignore the focusout of a menu that has already been replaced/removed.
		if (gContextMenuElement !== menu) { return; }
		if (!menu.contains(event.relatedTarget)) { hideContextMenu(); }
	});
	menu.addEventListener("contextmenu", event => event.preventDefault());

	document.body.appendChild(menu);
	const rect = menu.getBoundingClientRect();
	menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
	menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
	gContextMenuElement = menu;
	gRefreshContextMenu = () => {
		const active = document.activeElement;
		const disabledStates = entries.map(entry => entry.isDisabled());
		const activeIndex = entries.findIndex(entry => entry.button === active);
		let nextFocus = null;
		if (activeIndex >= 0 && disabledStates[activeIndex] && !active.disabled) {
			// The focused item is about to be disabled: hand focus to the next
			// enabled item before disabling it so focusout does not close the menu.
			for (let offset = 1; offset <= entries.length; offset++) {
				const index = (activeIndex + offset) % entries.length;
				if (!disabledStates[index]) {
					nextFocus = entries[index].button;
					break;
				}
			}
		}
		// Enable items first so a replacement focus target is focusable, then
		// move focus before disabling the previously focused item.
		for (let index = 0; index < entries.length; index++) {
			const button = entries[index].button;
			if (!disabledStates[index] && button.disabled) { button.disabled = false; }
		}
		if (nextFocus) { nextFocus.focus(); }
		for (let index = 0; index < entries.length; index++) {
			const button = entries[index].button;
			if (disabledStates[index] && !button.disabled) { button.disabled = true; }
		}
	};
	const first = menu.querySelector(".context-menu-item:not(:disabled)");
	if (first) { first.focus(); }
}

/** Fill a hover card's text from its current data-meta. */
function updateTooltipText(element, image) {
	const text = element.querySelector(".tooltip-text");
	if (!text || !element.dataset.meta) { return; }
	text.textContent = EventListener.formatMetadata(
		element.dataset.meta,
		image,
		element.dataset.name || "",
		element.dataset.kind || "file",
	);
}

/** Refresh the metadata tooltip if the card is hovered while its image settles. */
function refreshTooltip(image) {
	const card = image.closest(".tooltip");
	if (!card || !card.matches(":hover")) { return; }
	updateTooltipText(card, image);
}

/**
 * Original images are expensive (a 24 MP photo is several MB on disk and
 * ~92 MiB once decoded), so only a few load at a time. The rest wait in
 * visual order; a slow remote link therefore degrades gracefully instead of
 * opening dozens of parallel transfers.
 */
const IMAGE_LOAD_CONCURRENCY = 6;
/** Images waiting for a free load slot, in the order the observer saw them. */
const gImageLoadQueue = [];
let gImageLoadsActive = 0;

function pumpImageLoads() {
	while (gImageLoadsActive < IMAGE_LOAD_CONCURRENCY && gImageLoadQueue.length > 0) {
		const image = gImageLoadQueue.shift();
		delete image.dataset.loadQueued;
		// Virtual scrolling can detach a card while it waits for a slot.
		if (!image.isConnected || !image.dataset.src) { continue; }
		startImageLoad(image);
	}
}

function startImageLoad(image) {
	const realSrc = image.dataset.src;
	if (!realSrc) { return; }
	gImageLoadsActive++;
	image.dataset.loadSlot = "1";
	// Keep the placeholder URL so a failed real image can fall back
	// to it instead of showing the browser's broken-image icon.
	if (!image.dataset.placeholder) {
		image.dataset.placeholder = image.getAttribute("src") || "";
	}
	// Remember that a request has started: reloadImage must restart
	// it if a changed:true metadata batch arrives mid-load.
	image.dataset.loading = "1";
	image.dataset.real = "1";
	image.onload = () => {
		delete image.dataset.loading;
		// What is actually painted (thumbnail or original) tells the marquee
		// hit test where the scale-down image content sits inside the <img>
		// box. The tooltip's Dimensions still use naturalSize for originals
		// only, so a thumbnail never leaks its own size.
		if (image.naturalWidth > 0 && image.naturalHeight > 0) {
			image.dataset.renderedSize = `${image.naturalWidth} x ${image.naturalHeight}`;
		}
		// Only the real image's dimensions are meaningful here; the
		// 150x150 placeholder must not leak into the metadata tooltip, and a
		// generated thumbnail must not report its own size as the original's.
		if (image.dataset.real === "1" && image.dataset.thumb !== "1") {
			image.dataset.naturalSize = `${image.naturalWidth} x ${image.naturalHeight}`;
			delete image.dataset.failed;
		}
		image.classList.remove("unloaded");
		image.classList.add("loaded");
		refreshTooltip(image);
		releaseImageLoadSlot(image);
	};
	image.onerror = () => {
		delete image.dataset.loading;
		delete image.dataset.naturalSize;
		delete image.dataset.renderedSize;
		// A broken thumbnail falls back to the original, not to the tiny
		// placeholder; the slot stays held until that load settles.
		if (image.dataset.thumb === "1" && image.dataset.original) {
			delete image.dataset.thumb;
			image.dataset.src = image.dataset.original;
			image.dataset.real = "1";
			image.src = image.dataset.original;
			return;
		}
		// Fall back to the placeholder once. data-src is kept so a
		// later changed:true batch can retry the real image.
		if (!image.dataset.failed && image.dataset.real === "1"
			&& image.dataset.placeholder) {
			image.dataset.failed = "1";
			delete image.dataset.real;
			image.src = image.dataset.placeholder;
		}
		image.classList.remove("unloaded");
		image.classList.add("loaded");
		refreshTooltip(image);
		releaseImageLoadSlot(image);
	};
	image.src = realSrc;
}

function releaseImageLoadSlot(image) {
	// reloadImage can restart an already loaded image without taking a slot;
	// only the load that actually holds one may release it.
	if (image.dataset.loadSlot !== "1") { return; }
	delete image.dataset.loadSlot;
	gImageLoadsActive = Math.max(0, gImageLoadsActive - 1);
	pumpImageLoads();
}

/** Drop a queued or in-flight request for an element that is being unmounted. */
function cancelImageLoad(image) {
	if (image.dataset.loadQueued === "1") {
		const index = gImageLoadQueue.indexOf(image);
		if (index !== -1) { gImageLoadQueue.splice(index, 1); }
		delete image.dataset.loadQueued;
		return;
	}
	if (image.dataset.loadSlot !== "1") { return; }
	image.onload = null;
	image.onerror = null;
	delete image.dataset.loading;
	delete image.dataset.real;
	if (image.dataset.placeholder) {
		image.src = image.dataset.placeholder;
	}
	releaseImageLoadSlot(image);
}

/**
 * How far outside the viewport an image may sit before it is fetched. This is
 * sent by the extension (fexp.imagePrefetchPx) and also gates thumbnail
 * requests, so both knobs follow one user setting.
 */
let gImagePrefetchPx = 100;

function createImageObserver(prefetchPx) {
	return new IntersectionObserver(
		entries => {
			for (const entry of entries) {
				if (!entry.isIntersecting) { continue; }
				const image = entry.target;
				imageObserver.unobserve(image);
				if (!image.dataset.src
					|| image.dataset.loadQueued === "1"
					|| image.dataset.loadSlot === "1") { continue; }
				image.dataset.loadQueued = "1";
				gImageLoadQueue.push(image);
			}
			pumpImageLoads();
		},
		// The 3-row DOM overscan still keeps cards mounted and ready, but
		// originals no longer start loading several rows offscreen.
		{ rootMargin: `${prefetchPx}px 0px`, threshold: 0 },
	);
}

let imageObserver = createImageObserver(gImagePrefetchPx);

/** Apply fexp.imagePrefetchPx; rebuild the observer only when it changes. */
function applyImagePrefetch(prefetchPx) {
	if (!Number.isFinite(prefetchPx)) { return; }
	const clamped = Math.max(0, Math.min(800, prefetchPx));
	if (clamped === gImagePrefetchPx) { return; }
	gImagePrefetchPx = clamped;
	imageObserver.disconnect();
	imageObserver = createImageObserver(gImagePrefetchPx);
	const content = document.querySelector(".gallery-content");
	if (content) { EventListener.observeImages(content); }
}

function init() {
	initMessageListeners();
	EventListener.addAll();
	DOMManager.requestView();
}

function initMessageListeners() {
	window.addEventListener("message", event => {
		const message = event.data;
		if (!message) { return; }
		switch (message.command) {
			case "POST.gallery.responseView":
				DOMManager.applyView(message);
				break;
			case "POST.gallery.clipboardState":
				DOMManager.applyClipboardState(message);
				break;
			case "POST.gallery.pasteDone":
				gPastePending = false;
				DOMManager.endOperation();
				DOMManager.refreshContextMenuState();
				break;
			case "POST.gallery.pasteState":
				gPasteActive = message.busy === true;
				DOMManager.renderLoading();
				DOMManager.refreshContextMenuState();
				break;
			case "POST.gallery.regenerateDone":
				DOMManager.finishRegeneratingThumbnails();
				break;
			case "POST.gallery.responseItems":
				DOMManager.applyItems(message);
				break;
			case "POST.gallery.responseMetadata":
				DOMManager.applyMetadata(message);
				break;
			case "POST.gallery.responseFolderCounts":
				DOMManager.applyFolderCounts(message);
				break;
			case "POST.gallery.responseThumbnails":
				DOMManager.applyThumbnails(message);
				break;
			case "POST.gallery.responseError":
				DOMManager.handleError(message);
				break;
			case "POST.gallery.selectItem":
				DOMManager.selectItem(message.itemId);
				break;
		}
	});
}

class DOMManager {
	static htmlToDOM(html) {
		const template = document.createElement("template");
		template.innerHTML = html.trim();
		return template.content.firstChild;
	}

	static releaseItem(id) {
		const element = gRenderedItems.get(id);
		if (!element) { return; }
		EventListener.unobserveImages(element);
		element.remove();
		gRenderedItems.delete(id);
		const groupId = gRenderedItemGroup.get(id);
		if (groupId !== undefined) {
			const group = gRenderedGroups.get(groupId);
			if (group) { group.renderedIds.delete(id); }
			gRenderedItemGroup.delete(id);
		}
	}

	static releaseGroupItems(rendered) {
		for (const id of [...rendered.renderedIds]) { DOMManager.releaseItem(id); }
		rendered.renderedIds.clear();
	}

	static releaseGroup(groupId) {
		const rendered = gRenderedGroups.get(groupId);
		if (!rendered) { return; }
		DOMManager.releaseGroupItems(rendered);
		rendered.section.remove();
		gRenderedGroups.delete(groupId);
	}

	static releaseAllRendered() {
		for (const element of gRenderedItems.values()) {
			EventListener.unobserveImages(element);
		}
		gRenderedItems.clear();
		gRenderedItemGroup.clear();
		for (const rendered of gRenderedGroups.values()) { rendered.section.remove(); }
		gRenderedGroups.clear();
	}

	/** Order mounted elements without touching elements outside the window. */
	static syncChildren(parent, elements) {
		let cursor = parent.firstChild;
		for (const element of elements) {
			if (element === cursor) {
				cursor = cursor.nextSibling;
			} else {
				parent.insertBefore(element, cursor);
			}
		}
	}

	static requestView() {
		DOMManager.setLoading(true);
		vscode.postMessage({ command: "POST.gallery.requestView" });
	}

	/** Ask the extension for HTML of ids that are not cached or in flight. */
	static requestItems(ids) {
		if (!gView || ids.length === 0) { return; }
		const missing = [];
		for (const id of ids) {
			if (gItemHtml.has(id) || gGroupBarHtml.has(id)) { continue; }
			if (gPendingItemIds.has(id) || gPendingGroupIds.has(id)
				|| gFailedItemIds.has(id)) { continue; }
			missing.push(id);
		}
		if (missing.length === 0) { return; }
		const chunk = missing.slice(0, ITEM_REQUEST_CHUNK);
		for (const id of chunk) {
			if (gGroupById.has(id)) { gPendingGroupIds.add(id); }
			else { gPendingItemIds.add(id); }
		}
		vscode.postMessage({
			command: "POST.gallery.requestItems",
			generation: gGeneration,
			revision: gView.revision,
			ids: chunk,
		});
	}

	static renderLoading() {
		const status = document.querySelector(".toolbar .loading-status");
		if (status) {
			status.hidden = !(gScanLoading || gOperationBusy || gPastePending || gPasteActive
				|| gPathPending || gRegeneratingThumbnails);
		}
		// Busy-state changes also gate the toolbar Delete button.
		const deleteButton = document.querySelector(".toolbar .delete-button");
		if (deleteButton) {
			deleteButton.disabled = gSelection.size === 0 || isLocalActionBusy();
		}
	}

	static setLoading(loading) {
		gScanLoading = loading;
		DOMManager.renderLoading();
	}

	/** Keep the spinner visible across background stat/content messages. */
	static beginOperation() {
		gOperationBusy = true;
		DOMManager.renderLoading();
		DOMManager.refreshContextMenuState();
	}

	static endOperation() {
		gOperationBusy = false;
		DOMManager.renderLoading();
		DOMManager.refreshContextMenuState();
	}

	static handleError(message) {
		// Ignore errors from scans older than the content currently shown.
		if (typeof message.generation === "number" && message.generation < gGeneration) {
			return;
		}
		if (DOMManager.clearPathPending(message.pathRequestId)) {
			DOMManager.setPathDisplay();
		}
		DOMManager.endOperation();
		DOMManager.setLoading(false);
		DOMManager.refreshContextMenuState();
	}

	static scheduleRender() {
		if (gRenderRaf) { return; }
		gRenderRaf = requestAnimationFrame(() => {
			gRenderRaf = 0;
			DOMManager.renderView();
			// Wheel scrolling during a marquee drag mounts a new window; the
			// selection must be re-evaluated against it, not just re-rendered.
			if (gMarquee) { EventListener.updateMarquee(); }
		});
	}

	static renderView() {
		if (!gView) { return; }
		const contentElement = document.querySelector(".gallery-content");
		if (!contentElement) { return; }
		if (gView.viewMode === "recursive") {
			DOMManager.renderRecursive(contentElement);
		} else {
			DOMManager.renderFlat(contentElement);
		}
		DOMManager.requestVisibleThumbnails();
		if (gMarquee) { gMarquee.rects = null; }
	}

	/* ------------------------------ view model ------------------------------ */

	static applyView(message) {
		const content = JSON.parse(message.content);
		const previousRootPath = gRoot.path;
		const previousQuery = gView ? gView.query : "";
		const anchor = gView ? DOMManager.captureAnchor() : null;

		gGeneration = typeof content.generation === "number" ? content.generation : gGeneration;
		hideContextMenu();
		DOMManager.clearPathPending(content.pathRequestId);
		DOMManager.endOperation();
		DOMManager.setLoading(false);

		gRoot = content.root;
		gSort = content.sort;
		gViewMode = content.viewMode;
		gView = content;

		DOMManager.rebuildIndexes(content);
		const rootChanged = previousRootPath !== content.root.path;
		const queryChanged = previousQuery !== (content.query || "");
		if (rootChanged) {
			gCollapsedGroups.clear();
			// A debounced search typed in the previous folder must not follow us.
			if (gSearchTimer) {
				clearTimeout(gSearchTimer);
				gSearchTimer = null;
			}
			gSearchComposing = false;
		}

		DOMManager.resetRenderState();
		applyImagePrefetch(content.imagePrefetchPx);
		DOMManager.syncSearchInput(content, rootChanged);
		DOMManager.pruneSelection();
		DOMManager.updateToolbar();

		if (rootChanged || queryChanged) {
			// The reset position (0) is always reachable, even in the just-emptied
			// container, so jump first and mount only the top window once. The
			// spacer note below matters when restoring an anchor.
			window.scrollTo(0, 0);
			DOMManager.renderView();
		} else {
			// Render once so the virtual spacers restore the full scroll height,
			// otherwise restoring the anchor would be clamped on the emptied container.
			DOMManager.renderView();
			if (anchor && DOMManager.restoreAnchor(anchor)) {
				// The first render mounted the top window; mount the anchor window.
				DOMManager.renderView();
			}
		}
	}

	static rebuildIndexes(content) {
		gFlatIds = content.viewMode === "recursive"
			? []
			: (content.folders || []).concat(content.images || []);
		gFolderSet = new Set(content.folders || []);
		gImageSet = new Set();
		gGroupById = new Map();
		if (content.viewMode === "recursive") {
			for (const group of content.groups || []) {
				gGroupById.set(group.id, group);
				for (const id of group.imageIds) { gImageSet.add(id); }
			}
		} else {
			for (const id of content.images || []) { gImageSet.add(id); }
		}
		gVisibleIds = new Set();
		for (const id of gFolderSet) { gVisibleIds.add(id); }
		for (const id of gImageSet) { gVisibleIds.add(id); }
		gGroupLayoutCache = null;
		gModelOrderCache = null;
	}

	static resetRenderState() {
		DOMManager.releaseAllRendered();
		const contentElement = document.querySelector(".gallery-content");
		if (contentElement) { contentElement.replaceChildren(); }
		gItemHtml.clear();
		gItemMeta.clear();
		gFolderCounts.clear();
		gFolderCountRequests.clear();
		gThumbUrls.clear();
		gThumbRequested.clear();
		gThumbFailed.clear();
		gGroupBarHtml.clear();
		gPendingItemIds.clear();
		gPendingGroupIds.clear();
		gFailedItemIds.clear();
		gGroupLayoutCache = null;
		gModelOrderCache = null;
	}

	/* ------------------------------ anchor ------------------------------ */

	static flatColumns(contentElement) {
		return gViewMode === "list" ? 1 : computeGridCols(contentElement);
	}

	static flatPitch() {
		return gViewMode === "list" ? LIST_ROW_HEIGHT : GRID_PITCH;
	}

	static flatBasePadding() {
		return gViewMode === "list" ? 0 : GRID_PADDING;
	}

	/** Height of the sticky overlays covering the top of the content. */
	static stickyOffset() {
		return TOOLBAR_HEIGHT + (gViewMode === "list" ? LIST_HEADER_HEIGHT : 0);
	}

	/**
	 * Capture the item at the first pixel below the sticky header, plus its
	 * offset within the row. Capturing the raw viewport top would anchor the
	 * hidden row above the toolbar and lose the partial-row offset.
	 */
	static captureAnchor() {
		const contentElement = document.querySelector(".gallery-content");
		if (!contentElement || !gView) { return null; }
		const contentTop = contentTopOf(contentElement);
		const sticky = DOMManager.stickyOffset();
		const visibleTop = window.scrollY + sticky - contentTop;
		if (gView.viewMode === "recursive") {
			const layout = DOMManager.groupLayout(contentElement);
			const entries = layout.entries;
			if (entries.length === 0) { return null; }
			let entry = entries[entries.length - 1];
			for (const candidate of entries) {
				if (candidate.top + candidate.height > Math.max(0, visibleTop)) {
					entry = candidate;
					break;
				}
			}
			if (entry.collapsed || entry.rows === 0) {
				return {
					kind: "group",
					id: entry.group.id,
					offset: Math.max(0, Math.min(entry.height - 1, visibleTop - entry.top)),
				};
			}
			const gridTop = entry.top + GROUP_BAR_HEIGHT + GRID_PADDING;
			const row = Math.max(0, Math.min(entry.rows - 1,
				Math.floor((visibleTop - gridTop) / GRID_PITCH)));
			const index = Math.max(0, Math.min(
				entry.group.imageIds.length - 1,
				row * entry.cols,
			));
			const rowTop = gridTop + row * GRID_PITCH;
			return {
				kind: "item",
				id: entry.group.imageIds[index],
				groupId: entry.group.id,
				// May be negative in the padding above the first row; that keeps
				// the restore position exact at the very top of the list.
				offset: Math.max(-GRID_PITCH, Math.min(GRID_PITCH - 1, visibleTop - rowTop)),
			};
		}
		if (gFlatIds.length === 0) { return null; }
		const base = DOMManager.flatBasePadding();
		const pitch = DOMManager.flatPitch();
		const cols = DOMManager.flatColumns(contentElement);
		const y = visibleTop - base;
		const totalRows = Math.max(1, Math.ceil(gFlatIds.length / cols));
		const row = Math.max(0, Math.min(totalRows - 1, Math.floor(y / pitch)));
		const index = Math.min(gFlatIds.length - 1, row * cols);
		const rowTop = base + row * pitch;
		return {
			kind: "item",
			id: gFlatIds[index],
			// rowTop already includes the base padding; do not subtract it twice.
			offset: Math.max(-pitch, Math.min(pitch - 1, visibleTop - rowTop)),
		};
	}

	static restoreAnchor(anchor) {
		if (!anchor || !gView) { return false; }
		const contentElement = document.querySelector(".gallery-content");
		if (!contentElement) { return false; }
		const contentTop = contentTopOf(contentElement);
		const sticky = DOMManager.stickyOffset();
		const offset = typeof anchor.offset === "number" ? anchor.offset : 0;

		if (gView.viewMode === "recursive") {
			const layout = DOMManager.groupLayout(contentElement);
			const entry = anchor.kind === "item" && anchor.groupId !== undefined
				? layout.entries.find(candidate => candidate.group.id === anchor.groupId)
				: layout.entries.find(candidate => candidate.group.id === anchor.id);
			if (!entry) { return false; }
			if (anchor.kind === "group") {
				const groupOffset = Math.max(0, Math.min(entry.height - 1, offset));
				window.scrollTo(0, Math.max(0, contentTop + entry.top + groupOffset - sticky));
				return true;
			}
			if (entry.collapsed || entry.rows === 0) {
				// Its item is hidden now; show the group header instead.
				window.scrollTo(0, Math.max(0, contentTop + entry.top - sticky));
				return true;
			}
			const index = entry.group.imageIds.indexOf(anchor.id);
			if (index < 0) {
				window.scrollTo(0, Math.max(0, contentTop + entry.top - sticky));
				return true;
			}
			const row = Math.floor(index / entry.cols);
			const rowTop = entry.top + GROUP_BAR_HEIGHT + GRID_PADDING + row * GRID_PITCH;
			const rowOffset = Math.max(-GRID_PITCH, Math.min(GRID_PITCH - 1, offset));
			window.scrollTo(0, Math.max(0, contentTop + rowTop + rowOffset - sticky));
			return true;
		}

		if (anchor.kind !== "item") { return false; }
		const index = gFlatIds.indexOf(anchor.id);
		if (index < 0) { return false; }
		const cols = DOMManager.flatColumns(contentElement);
		const pitch = DOMManager.flatPitch();
		const base = DOMManager.flatBasePadding();
		const rowTop = base + Math.floor(index / cols) * pitch;
		const rowOffset = Math.max(-pitch, Math.min(pitch - 1, offset));
		window.scrollTo(0, Math.max(0, contentTop + rowTop + rowOffset - sticky));
		return true;
	}

	/* ------------------------------ item rendering ------------------------------ */

	static ensureItemElement(id, kind) {
		let element = gRenderedItems.get(id);
		const html = gItemHtml.get(id);
		if (element && element.dataset.virtualPlaceholder === "1" && html) {
			const real = DOMManager.htmlToDOM(html);
			element.replaceWith(real);
			gRenderedItems.set(id, real);
			DOMManager.attachItemState(id, real);
			return real;
		}
		if (element) { return element; }
		if (html) {
			element = DOMManager.htmlToDOM(html);
			DOMManager.attachItemState(id, element);
		} else {
			element = document.createElement("div");
			element.className = "gallery-item virtual-placeholder";
			if (kind === "folder") { element.className += " folder-item"; }
			if (gViewMode === "list") { element.className += " list-row"; }
			element.dataset.id = id;
			element.dataset.kind = kind;
			element.dataset.virtualPlaceholder = "1";
		}
		gRenderedItems.set(id, element);
		return element;
	}

	static attachItemState(id, element) {
		if (gSelection.has(id)) { element.classList.add("selected"); }
		element.classList.toggle("cut", gCutIds.has(id));
		const meta = gItemMeta.get(id);
		if (meta) { DOMManager.applyMetaToElement(element, meta); }
		DOMManager.applyCachedThumbnail(id, element);
		EventListener.observeImages(element);
	}

	static thumbnailBucket() {
		return gViewMode === "list" ? "list" : "grid";
	}

	/**
	 * Reuse a thumbnail that already arrived for this id (the element may have
	 * been unmounted and recreated while it was in flight).
	 */
	static applyCachedThumbnail(id, element) {
		const image = element.querySelector('img[data-thumb="1"]');
		if (!image) { return; }
		const url = gThumbUrls.get(`${DOMManager.thumbnailBucket()}:${id}`);
		if (url) {
			image.dataset.src = url;
			return;
		}
		if (gThumbFailed.has(id)) {
			if (image.dataset.original) {
				image.dataset.src = image.dataset.original;
			}
			delete image.dataset.thumb;
		}
	}

	/**
	 * Ask the extension for thumbnails of the images currently mounted. Called
	 * from renderView(); only ids not requested in this view are sent, so
	 * scrolling sends a small delta instead of the whole window every frame.
	 */
	static requestVisibleThumbnails() {
		if (!gView || !gView.thumbnails || !gView.thumbnails.enabled) { return; }
		const bucket = DOMManager.thumbnailBucket();
		const margin = gImagePrefetchPx;
		const top = -margin;
		const bottom = window.innerHeight + margin;
		const ids = [];
		for (const image of document.querySelectorAll('img[data-thumb="1"]')) {
			// Mounted DOM overscan may include several offscreen rows; only ask
			// for thumbnails inside the same prefetch band as original images.
			const rect = image.getBoundingClientRect();
			if (rect.bottom < top || rect.top > bottom) { continue; }
			const item = image.closest("[data-id]");
			const id = item && item.dataset.id;
			if (!id || gThumbRequested.has(id) || gThumbFailed.has(id)) { continue; }
			const cached = gThumbUrls.get(`${bucket}:${id}`);
			if (cached) {
				gThumbRequested.add(id);
				image.dataset.src = cached;
				EventListener.observeImages(image);
				continue;
			}
			gThumbRequested.add(id);
			ids.push(id);
		}
		if (ids.length > 0) {
			vscode.postMessage({
				command: "POST.gallery.requestThumbnails",
				bucket,
				ids,
			});
		}
	}

	/** Merge generated thumbnail URLs (or fallback decisions) into the view. */
	static applyThumbnails(message) {
		if (!gView || message.generation !== gView.generation) { return; }
		const bucket = message.bucket === "list" ? "list" : "grid";
		const images = message.images || {};
		for (const id of Object.keys(images)) {
			const entry = images[id] || {};
			if (entry.src) {
				gThumbUrls.set(`${bucket}:${id}`, entry.src);
				if (bucket !== DOMManager.thumbnailBucket()) { continue; }
				const element = gRenderedItems.get(id);
				const image = element && element.querySelector('img[data-thumb="1"]');
				if (!image) { continue; }
				image.dataset.src = entry.src;
				EventListener.observeImages(element);
				continue;
			}
			if (entry.fallback) {
				gThumbFailed.add(id);
				gThumbRequested.add(id);
				if (bucket !== DOMManager.thumbnailBucket()) { continue; }
				const element = gRenderedItems.get(id);
				const image = element && element.querySelector('img[data-thumb="1"]');
				if (!image) { continue; }
				// Thumbnail generation is unavailable for this file; the
				// original becomes the image source.
				if (image.dataset.original) {
					image.dataset.src = image.dataset.original;
				}
				delete image.dataset.thumb;
				EventListener.observeImages(element);
			}
		}
	}

	static applyMetaToElement(element, meta) {
		DOMManager.mergeCardMeta(element, meta);
		const image = element.querySelector("img[data-src]");
		if (image) { DOMManager.applyImageMeta(image, meta); }
		if (gViewMode === "list") {
			// Folders have no size; keep their "—" instead of blanking the cell.
			if (Number.isFinite(meta.size)) {
				DOMManager.setText(element, ".col-size", formatGallerySize(meta.size));
			}
			// Count-only updates (hover counts) must not blank the date columns.
			if (Number.isFinite(meta.mtime)) {
				DOMManager.setText(element, ".col-mtime", formatGalleryDate(meta.mtime));
			}
			if (Number.isFinite(meta.ctime)) {
				DOMManager.setText(element, ".col-ctime", formatGalleryDate(meta.ctime));
			}
		}
		// A change only needs one cache-busted load. Without this, scrolling an
		// item out and back would reload its thumbnail every time.
		if (meta.changed) { meta.changed = false; }
		// Metadata can arrive while the card is already hovered (the first
		// stat batch races the 0.8s tooltip delay); keep the visible text in
		// sync instead of waiting for the pointer to leave and re-enter.
		if (element.matches(":hover")) {
			updateTooltipText(element, element.querySelector("img.image"));
		}
	}

	static applyItems(message) {
		if (!gView || message.generation !== gView.generation
			|| message.revision !== gView.revision) { return; }
		const items = message.items || {};
		for (const id of Object.keys(items)) {
			const html = items[id].html || "";
			gItemHtml.set(id, html);
			if (!html) { gFailedItemIds.add(id); }
		}
		trimCache(gItemHtml, ITEM_HTML_CACHE_LIMIT,
			id => gRenderedItems.has(id));
		const groupBars = message.groupBars || {};
		for (const id of Object.keys(groupBars)) {
			const html = groupBars[id].html || "";
			gGroupBarHtml.set(id, html);
			if (!html) { gFailedItemIds.add(id); }
		}
		trimCache(gGroupBarHtml, GROUP_BAR_CACHE_LIMIT,
			id => gRenderedGroups.has(id));
		for (const id of message.requested || []) {
			gPendingItemIds.delete(id);
			gPendingGroupIds.delete(id);
			if (!items[id] && !groupBars[id]) { gFailedItemIds.add(id); }
		}
		DOMManager.scheduleRender();
	}

	static applyMetadata(message) {
		if (!gView || message.generation !== gView.generation) { return; }
		const images = message.images || {};
		for (const id of Object.keys(images)) {
			const meta = images[id];
			gItemMeta.set(id, meta);
			const element = gRenderedItems.get(id);
			if (element && element.dataset.virtualPlaceholder !== "1") {
				DOMManager.applyMetaToElement(element, meta);
			}
		}
		const folders = message.folders || {};
		for (const id of Object.keys(folders)) {
			// Hover counts may have arrived before this stat batch; keep them.
			const counts = gFolderCounts.get(id);
			const meta = counts ? Object.assign({}, folders[id], counts) : folders[id];
			gItemMeta.set(id, meta);
			// List rows fill their date columns; grid cards and recursive folder
			// bars merge the timestamps into their hover metadata.
			const element = gRenderedItems.get(id);
			if (element && element.dataset.virtualPlaceholder !== "1") {
				DOMManager.applyMetaToElement(element, meta);
			}
			const rendered = gRenderedGroups.get(id);
			if (rendered && rendered.bar
				&& rendered.bar.dataset.virtualPlaceholder !== "1") {
				DOMManager.applyMetaToElement(rendered.bar, meta);
			}
		}
		trimCache(gItemMeta, ITEM_META_CACHE_LIMIT,
			id => gRenderedItems.has(id) || gRenderedGroups.has(id));
		if (message.done) { DOMManager.setLoading(false); }
	}

	/**
	 * Merge the lazily read direct-child counts of a folder into its hover
	 * card. The card may already be visible, so re-render it in place.
	 */
	static applyFolderCounts(message) {
		if (!gView || message.generation !== gView.generation) { return; }
		const id = message.id;
		if (typeof id !== "string") { return; }
		if (message.error) {
			// The id stays in gFolderCountRequests: an unreadable folder is not
			// retried on every hover, it just omits the count row.
			return;
		}
		const counts = {
			folderCount: Number.isFinite(message.folders) ? message.folders : 0,
			fileCount: Number.isFinite(message.files) ? message.files : 0,
		};
		gFolderCounts.set(id, counts);
		const meta = gItemMeta.get(id);
		if (meta) {
			Object.assign(meta, counts);
		} else {
			gItemMeta.set(id, { ...counts });
		}
		const element = gRenderedItems.get(id);
		if (element && element.dataset.virtualPlaceholder !== "1") {
			DOMManager.applyMetaToElement(element, counts);
		}
		const rendered = gRenderedGroups.get(id);
		if (rendered && rendered.bar && rendered.bar.dataset.virtualPlaceholder !== "1") {
			DOMManager.applyMetaToElement(rendered.bar, counts);
		}
	}

	/** Cut items are dimmed; the clipboard itself lives in the extension. */
	static applyClipboardState(message) {
		gClipboard = {
			count: typeof message.count === "number" ? message.count : 0,
			isCut: message.isCut === true,
		};
		gCutIds = new Set(Array.isArray(message.ids) ? message.ids : []);
		for (const [id, element] of gRenderedItems) {
			element.classList.toggle("cut", gCutIds.has(id));
		}
		for (const [groupId, rendered] of gRenderedGroups) {
			rendered.section.classList.toggle("cut", gCutIds.has(groupId));
		}
		DOMManager.refreshContextMenuState();
	}

	/** Keep an open context menu's item states in sync with busy/clipboard changes. */
	static refreshContextMenuState() {
		if (typeof gRefreshContextMenu === "function") { gRefreshContextMenu(); }
	}

	static mergeCardMeta(element, meta) {
		let data;
		try {
			data = JSON.parse(element.dataset.meta || "{}");
		} catch {
			data = {};
		}
		// Guard every field: hover-count updates carry counts only, and a failed
		// stat must not erase metadata that is already shown.
		if (Number.isFinite(meta.size)) { data.size = meta.size; }
		if (Number.isFinite(meta.mtime)) { data.mtime = meta.mtime; }
		if (Number.isFinite(meta.ctime)) { data.ctime = meta.ctime; }
		if (Number.isFinite(meta.folderCount)) { data.folderCount = meta.folderCount; }
		if (Number.isFinite(meta.fileCount)) { data.fileCount = meta.fileCount; }
		element.dataset.meta = JSON.stringify(data);
	}

	static applyImageMeta(image, meta) {
		if (meta.changed) {
			DOMManager.reloadImage(image);
			return;
		}
		// The element may not have been observed yet; point it at the real
		// cache-busting timestamp before the image request starts. Thumbnail
		// URLs carry the cache file's own stamp and must keep it.
		if (image.dataset.thumb !== "1"
			&& image.classList.contains("unloaded") && image.dataset.src) {
			image.dataset.src = DOMManager.withMtime(image.dataset.src, meta.mtime);
		}
	}

	/** Add or update the `t=` cache key without duplicating query parameters. */
	static withMtime(url, mtime) {
		if (!mtime) { return url; }
		if (/([?&])t=\d+/.test(url)) {
			return url.replace(/([?&])t=\d+/, `$1t=${mtime}`);
		}
		const separator = url.includes("?") ? "&" : "?";
		return `${url}${separator}t=${mtime}`;
	}

	static reloadImage(image) {
		const current = image.dataset.src || image.getAttribute("src") || "";
		if (!current) { return; }
		const base = current.replace(/[?&]cache=\d+/, "");
		const separator = base.includes("?") ? "&" : "?";
		const next = `${base}${separator}cache=${Date.now()}`;
		image.dataset.src = next;
		// The file may have changed; do not show stale dimensions or keep the
		// previous failure state while the new request is in flight.
		delete image.dataset.naturalSize;
		delete image.dataset.renderedSize;
		delete image.dataset.failed;
		// Restart the load when it already started (class stays "unloaded"
		// until onload fires) so an in-flight stale request is discarded.
		if (image.dataset.loading === "1" || !image.classList.contains("unloaded")) {
			image.dataset.real = "1";
			image.src = next;
		}
	}

	static setText(element, selector, text) {
		const node = element.querySelector(selector);
		if (node) { node.textContent = text; }
	}

	/* ------------------------------ flat window ------------------------------ */

	static renderFlat(contentElement) {
		if (gView.missing) {
			DOMManager.showEmpty(contentElement, MISSING_FOLDER_TEXT);
			return;
		}
		const total = gFlatIds.length;
		if (total === 0) {
			DOMManager.showEmpty(contentElement, gView.query
				? tr("webview.empty.noMatches", gView.query)
				: tr("webview.empty.noFiles"));
			return;
		}
		DOMManager.clearEmpty(contentElement);

		const listMode = gViewMode === "list";
		const cols = listMode ? 1 : computeGridCols(contentElement);
		const pitch = listMode ? LIST_ROW_HEIGHT : GRID_PITCH;
		const basePad = listMode ? 0 : GRID_PADDING;
		const totalRows = Math.max(1, Math.ceil(total / cols));
		const contentTop = contentTopOf(contentElement);
		const scrollTop = window.scrollY - contentTop - basePad;
		const viewport = window.innerHeight;

		let firstRow = Math.floor(Math.max(0, scrollTop) / pitch) - OVERSCAN_ROWS;
		let lastRow = Math.ceil((Math.max(0, scrollTop) + viewport) / pitch) + OVERSCAN_ROWS;
		firstRow = Math.max(0, Math.min(firstRow, totalRows - 1));
		lastRow = Math.max(firstRow, Math.min(lastRow, totalRows - 1));
		const startIndex = firstRow * cols;
		const endIndex = Math.min(total, (lastRow + 1) * cols);

		contentElement.style.paddingTop = `${basePad + firstRow * pitch}px`;
		contentElement.style.paddingBottom =
			`${basePad + Math.max(0, totalRows - 1 - lastRow) * pitch}px`;

		const desiredIds = gFlatIds.slice(startIndex, endIndex);
		const desired = new Set(desiredIds);
		for (const id of [...gRenderedItems.keys()]) {
			if (!desired.has(id)) { DOMManager.releaseItem(id); }
		}
		const elements = [];
		for (const id of desiredIds) {
			elements.push(DOMManager.ensureItemElement(
				id,
				gFolderSet.has(id) ? "folder" : "file",
			));
		}
		DOMManager.syncChildren(contentElement, elements);
		DOMManager.requestItems(desiredIds);
	}

	static showEmpty(contentElement, text) {
		DOMManager.releaseAllRendered();
		contentElement.style.paddingTop = `${gViewMode === "grid" ? GRID_PADDING : 0}px`;
		contentElement.style.paddingBottom = "0px";
		const empty = document.createElement("p");
		empty.className = "empty";
		empty.textContent = text;
		contentElement.replaceChildren(empty);
	}

	static clearEmpty(contentElement) {
		const first = contentElement.firstElementChild;
		if (first && first.classList.contains("empty")) { first.remove(); }
	}

	/* ------------------------------ recursive window ------------------------------ */

	static groupLayout(contentElement) {
		const cols = computeGroupCols(contentElement);
		const key = `${gView.revision}|${gCollapseVersion}|${cols}`;
		if (gGroupLayoutCache && gGroupLayoutCache.key === key) {
			return gGroupLayoutCache;
		}
		const entries = [];
		const indexById = new Map();
		let top = 0;
		for (const group of gView.groups || []) {
			const collapsed = gCollapsedGroups.has(group.id);
			// Empty-folder groups (showEmptyFolders) only render their bar.
			const rows = group.imageIds.length === 0
				? 0
				: Math.max(1, Math.ceil(group.imageIds.length / cols));
			const expandedHeight = GROUP_BAR_HEIGHT + GROUP_BORDER + (rows > 0
				? GRID_PADDING * 2
					+ rows * GRID_ROW_HEIGHT
					+ Math.max(0, rows - 1) * GRID_GAP
				: 0);
			const height = collapsed || rows === 0
				? GROUP_BAR_HEIGHT + GROUP_BORDER
				: expandedHeight;
			entries.push({ group, top, height, rows, collapsed, cols });
			indexById.set(group.id, entries.length - 1);
			top += height;
		}
		gGroupLayoutCache = { key, entries, totalHeight: top, indexById, cols };
		return gGroupLayoutCache;
	}

	/**
	 * Index of the first group whose bottom edge is below `y`.
	 * If `y` is at/past the end, the last group is returned: defaulting to 0
	 * would make a transient past-end scroll mount the entire tree.
	 */
	static findEntryIndex(entries, y) {
		if (entries.length === 0) { return 0; }
		let low = 0;
		let high = entries.length - 1;
		let answer = entries.length - 1;
		while (low <= high) {
			const mid = (low + high) >> 1;
			if (entries[mid].top + entries[mid].height > y) {
				answer = mid;
				high = mid - 1;
			} else {
				low = mid + 1;
			}
		}
		return Math.max(0, Math.min(answer, entries.length - 1));
	}

	static renderRecursive(contentElement) {
		if (gView.missing) {
			DOMManager.showEmpty(contentElement, MISSING_FOLDER_TEXT);
			return;
		}
		if (!gView.groups || gView.groups.length === 0) {
			DOMManager.showEmpty(contentElement, gView.query
				? tr("webview.empty.noMatches", gView.query)
				: tr("webview.empty.noFilesTree"));
			return;
		}
		DOMManager.clearEmpty(contentElement);

		const layout = DOMManager.groupLayout(contentElement);
		const entries = layout.entries;
		const contentTop = contentTopOf(contentElement);
		// A resize/collapse can leave the scroll offset past the new content
		// height until the next layout clamp. Never let that mount the whole
		// tree while we wait for the clamp.
		const viewTop = Math.min(
			Math.max(0, window.scrollY - contentTop),
			Math.max(0, layout.totalHeight - 1),
		);
		const viewBottom = viewTop + window.innerHeight;

		const first = DOMManager.findEntryIndex(entries, viewTop - GROUP_OVERSCAN_PX);
		let last = first;
		while (last + 1 < entries.length
			&& entries[last + 1].top < viewBottom + GROUP_OVERSCAN_PX) {
			last++;
		}
		const firstTop = entries[first].top;
		const lastBottom = entries[last].top + entries[last].height;
		contentElement.style.paddingTop = `${firstTop}px`;
		contentElement.style.paddingBottom =
			`${Math.max(0, layout.totalHeight - lastBottom)}px`;

		for (const groupId of [...gRenderedGroups.keys()]) {
			const index = layout.indexById.get(groupId);
			if (index === undefined || index < first || index > last) {
				DOMManager.releaseGroup(groupId);
			}
		}

		const sections = [];
		for (let index = first; index <= last; index++) {
			const entry = entries[index];
			sections.push(DOMManager.ensureGroupSection(entry));
			DOMManager.renderGroupItems(entry, viewTop, viewBottom);
		}
		DOMManager.syncChildren(contentElement, sections);

		const barIds = [];
		for (let index = first; index <= last; index++) {
			const groupId = entries[index].group.id;
			if (!gGroupBarHtml.has(groupId) && !gFailedItemIds.has(groupId)) {
				barIds.push(groupId);
			}
		}
		DOMManager.requestItems(barIds);
	}

	static ensureGroupSection(entry) {
		const groupId = entry.group.id;
		let rendered = gRenderedGroups.get(groupId);
		if (!rendered) {
			const section = document.createElement("div");
			section.className = "folder-group";
			section.dataset.id = groupId;
			const grid = document.createElement("div");
			grid.className = "group-grid";
			let bar;
			const barHtml = gGroupBarHtml.get(groupId);
			if (barHtml) {
				bar = DOMManager.htmlToDOM(barHtml);
			} else {
				bar = document.createElement("button");
				bar.type = "button";
				// folder-item keeps right-click target detection (Cut/Copy/
				// Reveal/Paste) working before the real bar HTML arrives.
				bar.className = "folder-bar folder-item virtual-placeholder-bar";
				bar.dataset.id = groupId;
				bar.dataset.kind = "folder";
				bar.dataset.virtualPlaceholder = "1";
				// The root group bar's folder is the open root itself; keep the
				// path on the placeholder so root-group menu actions stay disabled.
				if (typeof entry.group.path === "string" && entry.group.path.length > 0) {
					bar.dataset.path = entry.group.path;
				}
			}
			section.append(bar, grid);
			rendered = { section, bar, grid, renderedIds: new Set(), groupId };
			gRenderedGroups.set(groupId, rendered);
		} else if (rendered.bar.dataset.virtualPlaceholder === "1") {
			const barHtml = gGroupBarHtml.get(groupId);
			if (barHtml) {
				const real = DOMManager.htmlToDOM(barHtml);
				rendered.bar.replaceWith(real);
				rendered.bar = real;
				rendered.metaKey = undefined;
			}
		}
		// A bar created from cached HTML may predate its stat result; merge the
		// cached metadata so the hover card does not fall back to 1970 dates.
		// Keep the last-applied key so render frames do not re-parse it.
		const barMeta = gItemMeta.get(groupId);
		if (barMeta && rendered.bar.dataset.virtualPlaceholder !== "1") {
			const metaKey = `${barMeta.mtime}:${barMeta.ctime}`;
			if (rendered.metaKey !== metaKey) {
				DOMManager.applyMetaToElement(rendered.bar, barMeta);
				rendered.metaKey = metaKey;
			}
		}
		DOMManager.updateGroupBar(rendered, entry.group);
		return rendered.section;
	}

	static setBarCollapsed(bar, collapsed) {
		if (!bar) { return; }
		bar.dataset.state = collapsed ? "collapsed" : "expanded";
		const arrow = bar.querySelector(".folder-arrow");
		if (arrow) {
			const next = collapsed ? arrow.dataset.chevronRight : arrow.dataset.chevronDown;
			// Re-assigning the same src can retrigger a request on every scroll frame.
			if (next && arrow.getAttribute("src") !== next) { arrow.src = next; }
		}
	}

	static updateGroupBar(rendered, group) {
		const collapsed = gCollapsedGroups.has(group.id);
		const n = group.imageIds.length;
		const empty = n === 0;
		rendered.section.classList.toggle("collapsed", collapsed);
		// Keep this distinct from the generic `.empty` message class: reusing
		// `.empty` on the section inherited its 40px padding and opacity.
		rendered.section.classList.toggle("is-empty", empty);
		rendered.section.classList.toggle("cut", gCutIds.has(group.id));
		DOMManager.setBarCollapsed(rendered.bar, collapsed);
		if (empty) { rendered.bar.dataset.empty = "1"; }
		else { delete rendered.bar.dataset.empty; }
		const title = rendered.bar.querySelector(".folder-bar-title");
		if (title && title.textContent !== group.label) {
			title.textContent = group.label;
		}
		const count = rendered.bar.querySelector(".folder-bar-count");
		if (count) {
			const text = tr(
				n === 1 ? "html.folderBar.fileCountOne" : "html.folderBar.fileCountOther",
				n,
			);
			if (count.textContent !== text) { count.textContent = text; }
		}
		rendered.bar.dataset.id = group.id;
		if (typeof group.path === "string" && group.path.length > 0) {
			rendered.bar.dataset.path = group.path;
		}
	}

	static renderGroupItems(entry, viewTop, viewBottom) {
		const rendered = gRenderedGroups.get(entry.group.id);
		if (!rendered) { return; }
		const grid = rendered.grid;
		if (entry.collapsed || entry.rows === 0) {
			DOMManager.releaseGroupItems(rendered);
			grid.replaceChildren();
			grid.style.paddingTop = "";
			grid.style.paddingBottom = "";
			return;
		}

		const ids = entry.group.imageIds;
		const cols = entry.cols;
		const rows = entry.rows;
		const gridTop = entry.top + GROUP_BAR_HEIGHT;
		const localTop = viewTop - gridTop - GRID_PADDING;
		const localBottom = viewBottom - gridTop - GRID_PADDING;
		let firstRow = Math.floor(localTop / GRID_PITCH) - 1;
		let lastRow = Math.ceil(localBottom / GRID_PITCH) + 1;
		firstRow = Math.max(0, Math.min(firstRow, rows - 1));
		lastRow = Math.max(firstRow, Math.min(lastRow, rows - 1));
		const start = firstRow * cols;
		const end = Math.min(ids.length, (lastRow + 1) * cols);

		grid.style.paddingTop = `${GRID_PADDING + firstRow * GRID_PITCH}px`;
		grid.style.paddingBottom =
			`${GRID_PADDING + Math.max(0, rows - 1 - lastRow) * GRID_PITCH}px`;

		const desiredIds = ids.slice(start, end);
		const desired = new Set(desiredIds);
		for (const id of [...rendered.renderedIds]) {
			if (!desired.has(id)) { DOMManager.releaseItem(id); }
		}
		const elements = [];
		for (const id of desiredIds) {
			rendered.renderedIds.add(id);
			gRenderedItemGroup.set(id, entry.group.id);
			elements.push(DOMManager.ensureItemElement(id, "file"));
		}
		DOMManager.syncChildren(grid, elements);
		DOMManager.requestItems(desiredIds);
	}

	/* ------------------------------ selection ------------------------------ */

	static pruneSelection() {
		for (const id of [...gSelection]) {
			if (!gVisibleIds.has(id)) { gSelection.delete(id); }
		}
		if (gAnchorId && !gVisibleIds.has(gAnchorId)) { gAnchorId = null; }
	}

	static getCounts() {
		const counts = (gView && gView.counts) || {};
		return {
			folders: counts.folders || 0,
			images: counts.files || 0,
		};
	}

	static setElementSelected(id, selected) {
		const element = gRenderedItems.get(id);
		if (element) { element.classList.toggle("selected", selected); }
	}

	/** Update selection by diffing against the previous set. */
	static setSelection(next) {
		const previous = gSelection;
		let changed = false;
		for (const id of previous) {
			if (!next.has(id)) {
				DOMManager.setElementSelected(id, false);
				changed = true;
			}
		}
		for (const id of next) {
			if (!previous.has(id)) {
				DOMManager.setElementSelected(id, true);
				changed = true;
			}
		}
		gSelection = next;
		if (changed) { DOMManager.updateSelectionInfo(); }
		DOMManager.notifySelectionChanged();
	}

	/**
	 * Report the selected image so a viewer opened from the gallery can follow
	 * selection changes. Only single selections are sent: Ctrl+Click and
	 * marquee multi-selections leave the viewer on the last shown image.
	 */
	static notifySelectionChanged() {
		// A marquee updates the selection on every mousemove; only report its
		// final state (onMarqueeUp calls this again).
		if (gMarquee) { return; }
		const itemId = gSelection.size === 1 ? [...gSelection][0] : null;
		if (itemId === gNotifiedSelectionId) { return; }
		gNotifiedSelectionId = itemId;
		vscode.postMessage({ command: "POST.gallery.selectionChanged", itemId });
	}

	/** Select a single id after the extension renamed an item (its id changed). */
	static selectItem(itemId) {
		if (typeof itemId !== "string" || !gView) { return; }
		if (!gFolderSet.has(itemId) && !gImageSet.has(itemId)) { return; }
		DOMManager.setSelection(new Set([itemId]));
		gAnchorId = itemId;
	}

	static updateSelectionInfo() {
		const selectionInfo = document.querySelector(".toolbar .selection-info");
		const selectedCount = gSelection.size;
		const counts = DOMManager.getCounts();
		if (selectionInfo) {
			if (selectedCount > 0) {
				// Keep the view's totals visible while items are selected.
				selectionInfo.textContent = [
					tr("webview.status.selected", selectedCount),
					tr(
						counts.folders === 1 ? "webview.status.folderOne" : "webview.status.folderOther",
						counts.folders,
					),
					tr(
						counts.images === 1 ? "webview.status.fileOne" : "webview.status.fileOther",
						counts.images,
					),
				].join(LIST_SEPARATOR);
			} else if (gView && gView.query) {
				// In recursive view the "folders" are group headers, not matches.
				const total = gViewMode === "recursive"
					? counts.images
					: counts.folders + counts.images;
				selectionInfo.textContent = tr(
					total === 1 ? "webview.status.matchOne" : "webview.status.matchOther",
					total,
				);
			} else {
				selectionInfo.textContent = [
					tr(
						counts.folders === 1 ? "webview.status.folderOne" : "webview.status.folderOther",
						counts.folders,
					),
					tr(
						counts.images === 1 ? "webview.status.fileOne" : "webview.status.fileOther",
						counts.images,
					),
				].join(LIST_SEPARATOR);
			}
		}
		const deleteButton = document.querySelector(".toolbar .delete-button");
		if (deleteButton) {
			deleteButton.disabled = selectedCount === 0 || isLocalActionBusy();
		}
	}

	/** Only mounted elements need a class update; offscreen state lives in gSelection. */
	static updateSelectionUI() {
		for (const [id, element] of gRenderedItems) {
			element.classList.toggle("selected", gSelection.has(id));
		}
		DOMManager.updateSelectionInfo();
	}

	/**
	 * Full model order used by Shift+Click and Ctrl/Cmd+A, so ranges and
	 * "select all" cover items that are not currently mounted.
	 */
	static getItemOrder() {
		if (!gView) { return []; }
		if (gView.viewMode === "recursive") {
			if (gModelOrderCache && gModelOrderCache.collapseVersion === gCollapseVersion) {
				return gModelOrderCache.ids;
			}
			const ids = [];
			for (const group of gView.groups) {
				if (gCollapsedGroups.has(group.id)) { continue; }
				for (const id of group.imageIds) { ids.push(id); }
			}
			gModelOrderCache = { collapseVersion: gCollapseVersion, ids };
			return ids;
		}
		return gFlatIds;
	}

	/* --------------------------- keyboard navigation --------------------------- */

	/** Index arrow navigation starts from: the selection, then the anchor. */
	static navigationAnchorIndex(order) {
		if (gSelection.size === 1) {
			const index = order.indexOf([...gSelection][0]);
			if (index >= 0) { return index; }
		}
		if (gAnchorId) {
			const index = order.indexOf(gAnchorId);
			if (index >= 0) { return index; }
		}
		// Multi-selection without a usable anchor (Ctrl/Cmd+A, marquee): the
		// first selected item is the focus, so Down/Right moves past it.
		for (let index = 0; index < order.length; index++) {
			if (gSelection.has(order[index])) { return index; }
		}
		return -1;
	}

	/** Expanded recursive groups, in display order, with their column count. */
	static navigationGroups(contentElement) {
		const cols = computeGroupCols(contentElement);
		const groups = [];
		for (const group of (gView.groups || [])) {
			if (gCollapsedGroups.has(group.id) || group.imageIds.length === 0) { continue; }
			groups.push({ ids: group.imageIds, cols });
		}
		return groups;
	}

	/**
	 * Id of the item one arrow step away in `direction`, or null at the edge.
	 * Grid views move by column; recursive grids stay inside their group for
	 * Up/Down and cross into the next/previous group on Left/Right, so the
	 * whole file tree can be traversed with the arrow keys.
	 */
	static navigationTarget(direction, contentElement) {
		if (!gView) { return null; }
		const backwards = direction === "up" || direction === "left";

		if (gView.viewMode === "recursive") {
			const groups = DOMManager.navigationGroups(contentElement);
			const hasItems = groups.some(group => group.ids.length > 0);
			if (!hasItems) { return null; }
			let anchorId = gSelection.size === 1 ? [...gSelection][0] : gAnchorId;
			if (!anchorId && gSelection.size > 0) {
				// Ctrl/Cmd+A or a marquee: start from the first selected file.
				for (const group of groups) {
					const first = group.ids.find(id => gSelection.has(id));
					if (first) { anchorId = first; break; }
				}
			}
			let groupIndex = -1;
			let localIndex = -1;
			if (anchorId) {
				for (let index = 0; index < groups.length; index++) {
					const candidate = groups[index].ids.indexOf(anchorId);
					if (candidate >= 0) {
						groupIndex = index;
						localIndex = candidate;
						break;
					}
				}
			}
			if (groupIndex < 0) {
				if (backwards) {
					const lastGroup = groups[groups.length - 1];
					return lastGroup.ids[lastGroup.ids.length - 1] ?? null;
				}
				return groups[0].ids[0] ?? null;
			}
			const group = groups[groupIndex];
			if (direction === "left") {
				if (localIndex > 0) { return group.ids[localIndex - 1]; }
				for (let index = groupIndex - 1; index >= 0; index--) {
					const ids = groups[index].ids;
					if (ids.length > 0) { return ids[ids.length - 1]; }
				}
				return null;
			}
			if (direction === "right") {
				if (localIndex + 1 < group.ids.length) { return group.ids[localIndex + 1]; }
				for (let index = groupIndex + 1; index < groups.length; index++) {
					const ids = groups[index].ids;
					if (ids.length > 0) { return ids[0]; }
				}
				return null;
			}
			const row = Math.floor(localIndex / group.cols);
			const lastRow = Math.ceil(group.ids.length / group.cols) - 1;
			if (direction === "up") {
				return row > 0 ? group.ids[localIndex - group.cols] ?? null : null;
			}
			if (row >= lastRow) { return null; }
			// A shorter last row still receives Down from the row above.
			return group.ids[Math.min(localIndex + group.cols, group.ids.length - 1)] ?? null;
		}

		const order = gFlatIds;
		if (order.length === 0) { return null; }
		const index = DOMManager.navigationAnchorIndex(order);
		if (index < 0) {
			return backwards ? order[order.length - 1] : order[0];
		}
		const cols = DOMManager.flatColumns(contentElement);
		if (direction === "left") { return index > 0 ? order[index - 1] : null; }
		if (direction === "right") { return index + 1 < order.length ? order[index + 1] : null; }
		if (direction === "up") { return index - cols >= 0 ? order[index - cols] : null; }
		const row = Math.floor(index / cols);
		const lastRow = Math.floor((order.length - 1) / cols);
		if (row >= lastRow) { return null; }
		return order[Math.min(index + cols, order.length - 1)];
	}

	/**
	 * Scroll the selected row into view, then mount its window. The sticky
	 * toolbar/list header covers the top of the viewport, so rows are aligned
	 * below it rather than at the raw scroll position.
	 */
	static scrollItemIntoView(id, contentElement) {
		if (!gView || !contentElement) { return; }
		const contentTop = contentTopOf(contentElement);
		const sticky = DOMManager.stickyOffset();
		let top;
		let height;
		if (gView.viewMode === "recursive") {
			const layout = DOMManager.groupLayout(contentElement);
			for (const entry of layout.entries) {
				if (entry.collapsed) { continue; }
				const index = entry.group.imageIds.indexOf(id);
				if (index < 0) { continue; }
				const row = Math.floor(index / entry.cols);
				top = contentTop + entry.top + GROUP_BAR_HEIGHT + GRID_PADDING + row * GRID_PITCH;
				height = GRID_ROW_HEIGHT;
				break;
			}
		} else {
			const index = gFlatIds.indexOf(id);
			if (index < 0) { return; }
			const cols = DOMManager.flatColumns(contentElement);
			top = contentTop + DOMManager.flatBasePadding()
				+ Math.floor(index / cols) * DOMManager.flatPitch();
			height = gViewMode === "list" ? LIST_ROW_HEIGHT : GRID_ROW_HEIGHT;
		}
		if (top === undefined) { return; }
		const visibleTop = window.scrollY + sticky;
		const visibleBottom = window.scrollY + window.innerHeight;
		if (top < visibleTop) {
			window.scrollTo(0, Math.max(0, top - sticky));
		} else if (top + height > visibleBottom) {
			window.scrollTo(0, Math.max(0, top + height - window.innerHeight));
		}
		DOMManager.renderView();
	}

	/** Mounted item elements, used by the marquee rectangle measurement. */
	static getVisibleItemElements() {
		return Array.from(document.querySelectorAll(".gallery-content .gallery-item"));
	}

	/* ------------------------------ search ------------------------------ */

	static syncSearchInput(content, force) {
		const input = document.querySelector(".toolbar .search-input");
		const value = content.query || "";
		if (input && (force || document.activeElement !== input)) {
			if (input.value !== value) { input.value = value; }
		}
		DOMManager.updateSearchCount();
	}

	static updateSearchCount() {
		const element = document.querySelector(".toolbar .search-count");
		if (!element) { return; }
		if (!gView || !gView.query) {
			element.hidden = true;
			element.textContent = "";
			element.title = "";
			return;
		}
		const counts = gView.counts || {};
		const total = gViewMode === "recursive"
			? (counts.files || 0)
			: (counts.folders || 0) + (counts.files || 0);
		element.hidden = false;
		element.textContent = `${total}`;
		element.title = `${total} match${total === 1 ? "" : "es"}`;
	}

	static commitSearch() {
		const input = document.querySelector(".toolbar .search-input");
		if (!input) { return; }
		if (gSearchTimer) {
			clearTimeout(gSearchTimer);
			gSearchTimer = null;
		}
		vscode.postMessage({ command: "POST.gallery.setSearch", query: input.value });
	}

	/* ------------------------------ path bar ------------------------------ */

	static pathElement() {
		return document.querySelector(".toolbar .current-path");
	}

	static pathDisplayText() {
		return gRoot.displayPath || gRoot.path || gRoot.name || "";
	}

	/** End the pending go-to-path request only when its own response arrives. */
	static clearPathPending(requestId) {
		if (!gPathPending || typeof requestId !== "number" || requestId !== gPathPendingId) {
			return false;
		}
		gPathPending = false;
		gPathPendingId = 0;
		DOMManager.renderLoading();
		return true;
	}

	static setPathDisplay() {
		const element = DOMManager.pathElement();
		if (!element) { return; }
		const text = DOMManager.pathDisplayText();
		element.title = text
			? `${text}\n${tr("webview.path.clickToEdit")}`
			: tr("webview.path.clickToEdit");
		if (gPathEditing || gPathPending) { return; }
		if (element.textContent !== text) { element.textContent = text; }
	}

	static startPathEdit() {
		const element = DOMManager.pathElement();
		if (!element || gPathEditing) { return; }
		gPathEditing = true;
		gPathOriginal = element.textContent || "";
		element.setAttribute("contenteditable", "plaintext-only");
		element.classList.add("editing");
		element.focus();
		const range = document.createRange();
		range.selectNodeContents(element);
		const selection = window.getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
	}

	static endPathEdit(revert) {
		const element = DOMManager.pathElement();
		if (!element) { return; }
		gPathEditing = false;
		element.removeAttribute("contenteditable");
		element.classList.remove("editing");
		EventListener.clearTextSelection();
		if (revert) { element.textContent = DOMManager.pathDisplayText(); }
	}

	static commitPathEdit() {
		const element = DOMManager.pathElement();
		if (!element || !gPathEditing) { return; }
		const value = (element.textContent || "").trim();
		const unchanged = !value || value === gPathOriginal;
		DOMManager.endPathEdit(false);
		if (unchanged) {
			DOMManager.setPathDisplay();
		} else {
			gPathPending = true;
			gPathPendingId = ++gPathRequestId;
			DOMManager.setLoading(true);
			vscode.postMessage({
				command: "POST.gallery.navigateToPath",
				path: value,
				requestId: gPathPendingId,
			});
		}
		element.blur();
	}

	static cancelPathEdit() {
		const element = DOMManager.pathElement();
		DOMManager.endPathEdit(true);
		if (element) { element.blur(); }
	}

	static updateToolbar() {
		DOMManager.setPathDisplay();
		document.querySelector(".toolbar .up-button").disabled = !gRoot.canGoUp;

		document.querySelector(".toolbar .view-grid").classList.toggle("active", gViewMode === "grid");
		document.querySelector(".toolbar .view-list").classList.toggle("active", gViewMode === "list");
		document.querySelector(".toolbar .view-recursive").classList.toggle("active", gViewMode === "recursive");
		document.querySelector(".toolbar .expand-all").hidden = gViewMode !== "recursive";
		document.querySelector(".toolbar .collapse-all").hidden = gViewMode !== "recursive";
		DOMManager.updateRegenerateThumbnailsButton();

		const contentElement = document.querySelector(".gallery-content");
		contentElement.classList.toggle("grid-view", gViewMode === "grid");
		contentElement.classList.toggle("list-view", gViewMode === "list");
		contentElement.classList.toggle("recursive-view", gViewMode === "recursive");
		document.querySelector(".list-header").hidden = gViewMode !== "list";

		document.querySelector(".toolbar .dropdown").value = gSort.valueName;
		const arrow = document.querySelector(".toolbar .sort-order-arrow-img");
		arrow.src = gSort.ascending ? arrow.dataset.arrowUp : arrow.dataset.arrowDown;

		for (const column of document.querySelectorAll(".list-header .sortable")) {
			const indicator = column.querySelector(".sort-indicator");
			const active = column.dataset.sort === gSort.valueName;
			indicator.textContent = active ? (gSort.ascending ? "▲" : "▼") : "";
			column.classList.toggle("active", active);
		}

		DOMManager.updateSearchCount();
		DOMManager.updateSelectionUI();
	}

	/** Show the regenerate-thumbnails action only when thumbnails can be generated. */
	static updateRegenerateThumbnailsButton() {
		const button = document.querySelector(".toolbar .regenerate-thumbnails-button");
		if (!button) { return; }
		const enabled = !!(gView && gView.thumbnails && gView.thumbnails.enabled);
		button.hidden = !enabled;
		// Keep the button focusable while busy so keyboard focus is not dropped;
		// the click handler ignores requests while regeneration is in progress.
		button.classList.toggle("busy", enabled && gRegeneratingThumbnails);
		if (gRegeneratingThumbnails) {
			button.setAttribute("aria-busy", "true");
			button.setAttribute("aria-disabled", "true");
		} else {
			button.setAttribute("aria-busy", "false");
			button.removeAttribute("aria-disabled");
		}
	}

	/** The extension finished clearing and refreshing every gallery. */
	static finishRegeneratingThumbnails() {
		gRegeneratingThumbnails = false;
		DOMManager.updateRegenerateThumbnailsButton();
		DOMManager.renderLoading();
	}
}

class EventListener {
	static addAll() {
		const content = document.querySelector(".gallery-content");
		content.addEventListener("click", EventListener.onContentClick);
		content.addEventListener("click", EventListener.onFolderBarClick);
		content.addEventListener("dblclick", EventListener.onContentDoubleClick);
		content.addEventListener("mousedown", EventListener.onContentMouseDown);
		content.addEventListener("mousedown", EventListener.onNameMouseDown);
		content.addEventListener("mouseover", EventListener.onContentMouseOver);
		content.addEventListener("mouseout", EventListener.onContentMouseOut);
		content.addEventListener("dragstart", EventListener.onDragStart);
		content.addEventListener("dragend", EventListener.onDragEnd);
		content.addEventListener("dragover", EventListener.onDragOver);
		content.addEventListener("dragleave", EventListener.onDragLeave);
		content.addEventListener("drop", EventListener.onDrop);
		content.addEventListener("contextmenu", EventListener.onContentContextMenu);

		const pathElement = document.querySelector(".toolbar .current-path");
		pathElement.addEventListener("click", EventListener.onPathClick);
		pathElement.addEventListener("keydown", EventListener.onPathKeyDown);
		pathElement.addEventListener("blur", EventListener.onPathBlur);
		pathElement.addEventListener("paste", EventListener.onPathPaste);

		const searchInput = document.querySelector(".toolbar .search-input");
		searchInput.addEventListener("input", EventListener.onSearchInput);
		searchInput.addEventListener("keydown", EventListener.onSearchKeyDown);
		searchInput.addEventListener("compositionstart", () => { gSearchComposing = true; });
		searchInput.addEventListener("compositionend", () => {
			gSearchComposing = false;
			EventListener.onSearchInput();
		});

		document.querySelector(".toolbar .up-button").addEventListener(
			"click", EventListener.navigateUp
		);
		document.querySelector(".toolbar .refresh-button").addEventListener(
			"click", () => {
				DOMManager.setLoading(true);
				vscode.postMessage({ command: "POST.gallery.refresh" });
			}
		);
		document.querySelector(".toolbar .delete-button").addEventListener(
			"click", EventListener.deleteSelection
		);
		document.querySelector(".toolbar .view-grid").addEventListener(
			"click", () => EventListener.setViewMode("grid")
		);
		document.querySelector(".toolbar .view-list").addEventListener(
			"click", () => EventListener.setViewMode("list")
		);
		document.querySelector(".toolbar .view-recursive").addEventListener(
			"click", () => EventListener.setViewMode("recursive")
		);
		document.querySelector(".toolbar .expand-all").addEventListener(
			"click", () => EventListener.setAllGroupsCollapsed(false)
		);
		document.querySelector(".toolbar .collapse-all").addEventListener(
			"click", () => EventListener.setAllGroupsCollapsed(true)
		);
		document.querySelector(".toolbar .regenerate-thumbnails-button").addEventListener(
			"click", EventListener.regenerateThumbnails
		);
		document.querySelector(".toolbar .dropdown").addEventListener(
			"change", EventListener.onDropdownChange
		);
		document.querySelector(".toolbar .sort-order-arrow").addEventListener(
			"click", EventListener.onSortOrderClick
		);
		document.querySelector(".list-header").addEventListener(
			"click", EventListener.onHeaderClick
		);

		document.addEventListener("keydown", EventListener.onKeyDown);
		window.addEventListener("dragover", event => event.preventDefault());
		window.addEventListener("drop", event => event.preventDefault());
		window.addEventListener("mousedown", event => {
			if (gContextMenuElement && !gContextMenuElement.contains(event.target)) {
				hideContextMenu();
			}
		});
		window.addEventListener("scroll", () => {
			if (gMarquee) { gMarquee.rects = null; }
			DOMManager.scheduleRender();
		}, { passive: true });
		window.addEventListener("scroll", event => {
			// Scrolling inside a long context menu must not close it.
			const target = event.target;
			if (gContextMenuElement && target && typeof target.nodeType === "number"
				&& gContextMenuElement.contains(target)) {
				return;
			}
			hideContextMenu();
		}, true);
		window.addEventListener("blur", () => {
			if (gMarquee) { EventListener.onMarqueeUp(); }
			hideContextMenu();
		});
		window.addEventListener("resize", () => {
			if (gMarquee) { gMarquee.rects = null; }
			gGroupLayoutCache = null;
			DOMManager.scheduleRender();
		});

		EventListener.observeImages(content);
	}

	static observeImages(root) {
		if (!root || !root.querySelectorAll) { return; }
		const images = root.matches && root.matches("img[data-src].unloaded")
			? [root]
			: root.querySelectorAll("img[data-src].unloaded");
		for (const image of images) {
			imageObserver.observe(image);
		}
	}

	static unobserveImages(root) {
		if (!root || !root.querySelectorAll) { return; }
		const images = root.matches && root.matches("img[data-src]")
			? [root]
			: root.querySelectorAll("img[data-src]");
		for (const image of images) {
			imageObserver.unobserve(image);
			// Unmounted cards must not keep queued slots or in-flight originals.
			cancelImageLoad(image);
		}
	}

	/* ------------------------------ selection ------------------------------ */

	/** Drop a leftover native text selection before an item-selection gesture. */
	static clearTextSelection() {
		const selection = window.getSelection();
		if (selection) { selection.removeAllRanges(); }
	}

	/**
	 * Whether a native selection sits entirely on selectable text (a file /
	 * folder name, or the idle path bar), rather than being a leftover or
	 * spanning other nodes. Only then does Ctrl/Cmd+C stay with the browser.
	 */
	static selectionIsCopyableText(selection) {
		if (!selection) { return false; }
		return EventListener.nodeIsCopyableText(selection.anchorNode)
			&& EventListener.nodeIsCopyableText(selection.focusNode);
	}

	static nodeIsCopyableText(node) {
		if (!node) { return false; }
		const element = node.nodeType === 1 ? node : node.parentElement;
		return !!(element && element.closest
			&& element.closest(".filename, .item-name, .list-row .col-name, .current-path"));
	}

	static onContentClick(event) {
		if (Date.now() < gSuppressClickUntil) {
			gSuppressClickUntil = 0;
			return;
		}
		// Selecting items is not a text gesture: drop any native selection left
		// behind by a rename-free name drag, path-box edit or Shift+Click so
		// Ctrl/Cmd+C acts on the items instead of stale text.
		EventListener.clearTextSelection();
		if (event.target.closest(".folder-bar")) { return; }
		const item = event.target.closest(".gallery-item");
		if (!item) {
			if (!(event.ctrlKey || event.metaKey || event.shiftKey)) {
				DOMManager.setSelection(new Set());
				gAnchorId = null;
			}
			return;
		}

		const itemId = item.dataset.id;
		const additive = event.ctrlKey || event.metaKey;

		if (event.shiftKey && gAnchorId) {
			const order = DOMManager.getItemOrder();
			const anchorIndex = order.indexOf(gAnchorId);
			const targetIndex = order.indexOf(itemId);
			if (anchorIndex >= 0 && targetIndex >= 0) {
				const next = new Set(additive ? gSelection : []);
				const start = Math.min(anchorIndex, targetIndex);
				const end = Math.max(anchorIndex, targetIndex);
				for (let index = start; index <= end; index++) {
					next.add(order[index]);
				}
				DOMManager.setSelection(next);
				return;
			}
		}

		if (additive) {
			const next = new Set(gSelection);
			if (next.has(itemId)) { next.delete(itemId); }
			else { next.add(itemId); }
			gAnchorId = itemId;
			DOMManager.setSelection(next);
		} else {
			gAnchorId = itemId;
			DOMManager.setSelection(new Set([itemId]));
		}
	}

	static onFolderBarClick(event) {
		const bar = event.target.closest(".folder-bar");
		if (!bar) { return; }
		const section = bar.closest(".folder-group");
		if (!section) { return; }

		const groupId = section.dataset.id;
		// An empty-folder group has nothing to expand or collapse; its bar is
		// still navigable by double-click and usable as a drop target.
		const group = gGroupById.get(groupId);
		if (group && group.imageIds.length === 0) { return; }
		const collapsed = !gCollapsedGroups.has(groupId);
		if (collapsed) { gCollapsedGroups.add(groupId); }
		else { gCollapsedGroups.delete(groupId); }
		gCollapseVersion++;
		gGroupLayoutCache = null;
		gModelOrderCache = null;
		DOMManager.renderView();
		if (gMarquee) { gMarquee.rects = null; }
	}

	static setAllGroupsCollapsed(collapsed) {
		if (!gView || gView.viewMode !== "recursive") { return; }
		// Clicking Expand All when everything is already expanded must not
		// re-anchor (that used to snap the viewport to the current group header).
		let changed = false;
		for (const group of gView.groups) {
			if (group.imageIds.length === 0) { continue; }
			if (gCollapsedGroups.has(group.id) !== collapsed) {
				changed = true;
				break;
			}
		}
		if (!changed) { return; }
		const anchor = DOMManager.captureAnchor();
		for (const group of gView.groups) {
			if (group.imageIds.length === 0) { continue; }
			if (collapsed) { gCollapsedGroups.add(group.id); }
			else { gCollapsedGroups.delete(group.id); }
		}
		gCollapseVersion++;
		gGroupLayoutCache = null;
		gModelOrderCache = null;
		DOMManager.renderView();
		// Keep the group at the top of the viewport in place.
		if (anchor) {
			DOMManager.restoreAnchor(anchor);
			DOMManager.renderView();
		}
		if (gMarquee) { gMarquee.rects = null; }
	}

	static onContentDoubleClick(event) {
		// Double-clicking the name edits it; elsewhere on the card still opens
		// the file / enters the folder (Explorer-like F2 rename).
		const nameElement = event.target.closest(".filename, .item-name, .list-row .col-name");
		if (nameElement) {
			const item = nameElement.closest(".gallery-item");
			if (item) {
				EventListener.renameItem(item.dataset.id);
				return;
			}
		}
		const folderBar = event.target.closest(".folder-bar");
		if (folderBar) {
			EventListener.navigate(folderBar.dataset.id);
			return;
		}
		const item = event.target.closest(".gallery-item");
		if (!item) { return; }
		if (item.dataset.kind === "folder") {
			EventListener.navigate(item.dataset.id);
		} else {
			EventListener.openImageViewer(item.dataset.id);
		}
	}

	static onContentMouseDown(event) {
		if (event.button !== 0) { return; }
		const card = event.target.closest(".gallery-item");
		if (card) {
			// Shift+Click keeps its range-selection semantics on the card and
			// must not start moving the file on a little pointer jitter.
			if (event.shiftKey) {
				EventListener.suppressCardDragUntilRelease(card);
				return;
			}
			const additive = event.ctrlKey || event.metaKey;
			const onName = event.target.closest(".filename, .item-name, .list-row .col-name");
			// A grid card's blank space starts a rubber band instead of moving
			// the file, like Windows Explorer; only the rendered thumbnail or
			// icon is a plain drag handle. Ctrl/Cmd + drag toggles a marquee
			// from anywhere outside the selectable name, so a multi-selection
			// drag never moves the item by accident. Disable the card's HTML5
			// drag for this gesture (onMarqueeUp restores it).
			if (!EventListener.isCardBlankSpot(event, card) && !(additive && !onName)) {
				return;
			}
			card.draggable = false;
			EventListener.startMarquee(event, card);
			return;
		}
		if (event.target.closest("button, input, select, textarea, a")) { return; }
		EventListener.startMarquee(event);
	}

	/**
	 * Disable a card's HTML5 drag for the current press without suppressing
	 * the click, so Shift+Click still applies its range selection while a
	 * small pointer movement cannot start moving the file.
	 */
	static suppressCardDragUntilRelease(card) {
		if (card.draggable === false) { return; }
		card.draggable = false;
		const restore = () => {
			card.draggable = true;
			window.removeEventListener("mouseup", restore);
			window.removeEventListener("mousedown", restore, true);
			window.removeEventListener("blur", restore);
		};
		window.addEventListener("mouseup", restore);
		window.addEventListener("mousedown", restore, true);
		window.addEventListener("blur", restore);
	}

	/**
	 * Whether the pointer is on blank space inside a grid card rather than on
	 * the rendered image/icon (drag-move) or the selectable name (text select).
	 * List rows keep their whole-row drag behavior.
	 */
	static isCardBlankSpot(event, card) {
		if (card.classList.contains("list-row")) { return false; }
		const target = event.target;
		if (target.closest(".filename, .item-name")) { return false; }
		const image = target.closest("img");
		if (!image) { return true; }
		// Folder and file-type icons are drawn at the element's own size.
		if (!image.classList.contains("image")) { return false; }
		return !EventListener.isPointOnRenderedImage(event.clientX, event.clientY, image);
	}

	/**
	 * Whether a point is on the visible part of a `scale-down` thumbnail.
	 * Letterbox space inside the <img> box belongs to the card and starts a
	 * marquee. `renderedSize` is recorded from the loaded thumbnail/original
	 * so thumbnails get this check too; `naturalSize` covers originals loaded
	 * before it existed. While neither is known (placeholder), the whole box
	 * counts as the image.
	 */
	static isPointOnRenderedImage(clientX, clientY, image) {
		const rect = image.getBoundingClientRect();
		if (clientX < rect.left || clientX > rect.right
			|| clientY < rect.top || clientY > rect.bottom) {
			return false;
		}
		const match = /^(\d+) x (\d+)$/.exec(
			image.dataset.renderedSize || image.dataset.naturalSize || ""
		);
		if (!match) { return true; }
		const naturalWidth = Number(match[1]);
		const naturalHeight = Number(match[2]);
		if (naturalWidth <= 0 || naturalHeight <= 0) { return true; }
		const scale = Math.min(1, rect.width / naturalWidth, rect.height / naturalHeight);
		const contentWidth = naturalWidth * scale;
		const contentHeight = naturalHeight * scale;
		const left = rect.left + (rect.width - contentWidth) / 2;
		const top = rect.top + (rect.height - contentHeight) / 2;
		return clientX >= left && clientX <= left + contentWidth
			&& clientY >= top && clientY <= top + contentHeight;
	}

	/**
	 * Names are selectable text. Disable the card's HTML5 drag for this
	 * gesture so dragging across the name selects it instead of moving the
	 * file; dragging from the thumbnail / icon still moves the card.
	 */
	static onNameMouseDown(event) {
		if (event.button !== 0) { return; }
		const name = event.target.closest(".filename, .item-name, .list-row .col-name");
		if (!name) { return; }
		const card = name.closest(".gallery-item");
		if (!card || card.draggable === false) { return; }
		if (event.shiftKey) {
			// Shift+Click is a range-selection gesture. Keep a small jitter from
			// dragging the file, but do not treat the press as a text drag: the
			// click must still apply the range selection.
			EventListener.suppressCardDragUntilRelease(card);
			return;
		}
		card.draggable = false;
		const startX = event.clientX;
		const startY = event.clientY;
		let moved = false;
		let restored = false;

		const onMove = moveEvent => {
			if (Math.abs(moveEvent.clientX - startX) > 3
				|| Math.abs(moveEvent.clientY - startY) > 3) {
				moved = true;
			}
		};
		const restore = () => {
			if (restored) { return; }
			restored = true;
			card.draggable = true;
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", onUp);
			window.removeEventListener("mousedown", onNextDown, true);
			window.removeEventListener("blur", restore);
		};
		const onUp = () => {
			// Suppress at the real release, not on a timer: a long text
			// selection must not turn into a card drag mid-gesture, and the
			// click after a selection drag must not replace the selection.
			if (moved) { gSuppressClickUntil = Date.now() + 250; }
			restore();
		};
		const onNextDown = () => { restore(); };

		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", onUp);
		// Releases outside the webview are restored on the next interaction,
		// never on a timer (a timer could re-enable dragging mid-gesture).
		window.addEventListener("mousedown", onNextDown, true);
		window.addEventListener("blur", restore);
	}

	static startMarquee(event, card) {
		// A marquee selects items, not text; a previous name selection must not
		// hijack the next Ctrl/Cmd+C.
		EventListener.clearTextSelection();
		const additive = event.ctrlKey || event.metaKey;
		if (!additive) {
			DOMManager.setSelection(new Set());
			gAnchorId = null;
		}

		const element = document.createElement("div");
		element.className = "marquee";
		document.body.appendChild(element);

		gMarquee = {
			card,
			startX: event.clientX,
			startY: event.clientY,
			// The drag origin is anchored in document coordinates: scrolling
			// must extend the swept area instead of moving the whole rectangle
			// away from items that were already selected.
			startScrollX: window.scrollX,
			startScrollY: window.scrollY,
			lastX: event.clientX,
			lastY: event.clientY,
			additive,
			initial: additive ? new Set(gSelection) : new Set(),
			// Items selected in an earlier frame; virtualization drops their
			// rects once they scroll out, so remember them here.
			confirmed: new Set(),
			moved: false,
			element,
			scrollTimer: undefined,
			rects: null,
		};
		gMarquee.scrollTimer = setInterval(EventListener.onMarqueeScroll, 30);
		window.addEventListener("mousemove", EventListener.onMarqueeMove);
		window.addEventListener("mouseup", EventListener.onMarqueeUp, { once: true });
		event.preventDefault();
	}

	static onMarqueeMove(event) {
		if (!gMarquee) { return; }
		gMarquee.lastX = event.clientX;
		gMarquee.lastY = event.clientY;
		if (Math.abs(event.clientX - gMarquee.startX) > 3
			|| Math.abs(event.clientY - gMarquee.startY) > 3) {
			gMarquee.moved = true;
		}
		EventListener.updateMarquee();
	}

	static onMarqueeScroll() {
		if (!gMarquee) { return; }
		const margin = 40;
		let delta = 0;
		if (gMarquee.lastY < margin) {
			delta = -Math.ceil((margin - gMarquee.lastY) / 4);
		} else if (gMarquee.lastY > window.innerHeight - margin) {
			delta = Math.ceil((gMarquee.lastY - (window.innerHeight - margin)) / 4);
		}
		if (delta === 0) { return; }
		window.scrollBy(0, delta);
		// Mount the newly visible window before measuring selection hits; the
		// scroll event that would normally invalidate the rects cache is
		// delivered asynchronously.
		gMarquee.rects = null;
		DOMManager.renderView();
		EventListener.updateMarquee();
	}

	/** Measure mounted item rectangles in document coordinates, then reuse them. */
	static measureItemRects() {
		const scrollX = window.scrollX;
		const scrollY = window.scrollY;
		const rects = [];
		for (const element of DOMManager.getVisibleItemElements()) {
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) { continue; }
			rects.push({
				id: element.dataset.id,
				left: rect.left + scrollX,
				top: rect.top + scrollY,
				right: rect.right + scrollX,
				bottom: rect.bottom + scrollY,
			});
		}
		return rects;
	}

	static updateMarquee() {
		if (!gMarquee) { return; }
		if (!gMarquee.rects) { gMarquee.rects = EventListener.measureItemRects(); }

		const scrollX = window.scrollX;
		const scrollY = window.scrollY;
		const startDocX = gMarquee.startX + gMarquee.startScrollX;
		const startDocY = gMarquee.startY + gMarquee.startScrollY;
		const lastDocX = gMarquee.lastX + scrollX;
		const lastDocY = gMarquee.lastY + scrollY;

		const x1 = Math.min(startDocX, lastDocX);
		const x2 = Math.max(startDocX, lastDocX);
		const y1 = Math.min(startDocY, lastDocY);
		const y2 = Math.max(startDocY, lastDocY);

		// The overlay is fixed-position, so convert the document-space
		// rectangle back to client coordinates for painting. Keep it below
		// the sticky toolbar so controls stay legible while the origin
		// scrolls out of view.
		const element = gMarquee.element;
		const paintLeft = Math.max(0, x1 - scrollX);
		const paintTop = Math.max(TOOLBAR_HEIGHT, y1 - scrollY);
		const paintRight = Math.min(window.innerWidth, x2 - scrollX);
		const paintBottom = Math.min(window.innerHeight, y2 - scrollY);
		element.style.left = `${paintLeft}px`;
		element.style.top = `${paintTop}px`;
		element.style.width = `${Math.max(0, paintRight - paintLeft)}px`;
		element.style.height = `${Math.max(0, paintBottom - paintTop)}px`;

		// A drag that only scrolls (pointer held still) still counts as a
		// marquee gesture once it sweeps a non-trivial area.
		if (x2 - x1 > 3 || y2 - y1 > 3) { gMarquee.moved = true; }

		const measured = new Set();
		const hits = new Set();
		for (const rect of gMarquee.rects) {
			measured.add(rect.id);
			if (rect.right >= x1 && rect.left <= x2
				&& rect.bottom >= y1 && rect.top <= y2) {
				hits.add(rect.id);
			}
		}
		// Items hit in an earlier frame but no longer mounted (scrolled out by
		// edge auto-scroll) keep their hit result; mounted items use the fresh
		// geometry above so shrinking the rectangle can deselect.
		const nextConfirmed = new Set(hits);
		for (const id of gMarquee.confirmed) {
			if (!measured.has(id)) { nextConfirmed.add(id); }
		}
		gMarquee.confirmed = nextConfirmed;
		const selection = new Set(gMarquee.initial);
		for (const id of nextConfirmed) {
			// Ctrl/Cmd + drag toggles like Ctrl/Cmd + click: swept items that
			// were selected at drag start are removed, the others are added.
			// Positions are always re-evaluated against `initial`, so dragging
			// back over an item restores its original state.
			if (gMarquee.additive && gMarquee.initial.has(id)) {
				selection.delete(id);
			} else {
				selection.add(id);
			}
		}
		DOMManager.setSelection(selection);
	}

	static onMarqueeUp() {
		if (!gMarquee) { return; }
		if (gMarquee.card) { gMarquee.card.draggable = true; }
		gMarquee.element.remove();
		clearInterval(gMarquee.scrollTimer);
		window.removeEventListener("mousemove", EventListener.onMarqueeMove);
		if (!gMarquee.moved) {
			if (!gMarquee.additive) {
				DOMManager.setSelection(new Set());
				gAnchorId = null;
			}
		} else {
			gAnchorId = null;
			gSuppressClickUntil = Date.now() + 250;
		}
		gMarquee = null;
		DOMManager.updateSelectionInfo();
		DOMManager.notifySelectionChanged();
	}

	static selectAll() {
		// Drop any native text selection (file names / the path box) so only
		// the item selection is highlighted after Ctrl/Cmd+A.
		EventListener.clearTextSelection();
		DOMManager.setSelection(new Set(DOMManager.getItemOrder()));
		gAnchorId = null;
	}

	/** Move the single selection one step in an arrow-key direction. */
	static moveSelection(direction) {
		if (!gView) { return; }
		// Selecting with the keyboard is not a text gesture; drop a native
		// selection left on a file name so Ctrl/Cmd+C keeps copying items.
		EventListener.clearTextSelection();
		// Arrow keys move the item selection even when a button (toolbar or a
		// recursive folder bar) was clicked last; hand focus back to the
		// document so Enter then acts on the selected item.
		const active = document.activeElement;
		if (active && active !== document.body && active.closest
			&& active.closest("button, a")) {
			active.blur();
		}
		const contentElement = document.querySelector(".gallery-content");
		if (!contentElement) { return; }
		const targetId = DOMManager.navigationTarget(direction, contentElement);
		if (!targetId) { return; }
		if (gSelection.size === 1 && gSelection.has(targetId)) { return; }
		gAnchorId = targetId;
		DOMManager.setSelection(new Set([targetId]));
		DOMManager.scrollItemIntoView(targetId, contentElement);
	}

	/* ------------------------------ drag & drop ------------------------------ */

	static onDragStart(event) {
		if (isLocalActionBusy()) {
			event.preventDefault();
			return;
		}
		// Dragging items is an item-selection gesture; a name text selection
		// left over from a previous drag must not hijack the next Ctrl/Cmd+C.
		EventListener.clearTextSelection();
		// A marquee started inside a card disabled its drag, but guard against
		// a dragstart slipping through before the browser honors draggable.
		if (gMarquee) {
			event.preventDefault();
			return;
		}
		const item = event.target.closest(".gallery-item");
		if (!item) {
			event.preventDefault();
			return;
		}
		if (!gSelection.has(item.dataset.id)) {
			gAnchorId = item.dataset.id;
			DOMManager.setSelection(new Set([item.dataset.id]));
		}

		gDragIds = new Set(gSelection);
		for (const element of document.querySelectorAll(".gallery-item.selected")) {
			element.classList.add("dragging");
		}
		event.dataTransfer.effectAllowed = "move";
		event.dataTransfer.setData("application/x-fexp-items", JSON.stringify([...gDragIds]));
		event.dataTransfer.setData("text/plain", item.dataset.name || "");
	}

	static onDragEnd() {
		gDragIds = new Set();
		for (const element of document.querySelectorAll(".gallery-item.dragging")) {
			element.classList.remove("dragging");
		}
		EventListener.clearDropTargets();
	}

	/**
	 * The folder a drop at `event` targets. In grid/list only folder cards (and
	 * recursive group bars) qualify; in recursive view the whole group section —
	 * bar and its file grid — belongs to that folder, so dropping anywhere over
	 * the group moves into it.
	 */
	static resolveDropFolder(event) {
		const section = event.target.closest(".folder-group");
		if (section && typeof section.dataset.id === "string") {
			return {
				id: section.dataset.id,
				element: section,
				bar: section.querySelector(".folder-bar"),
			};
		}
		const folder = event.target.closest(".folder-item");
		if (!folder || typeof folder.dataset.id !== "string") { return null; }
		return { id: folder.dataset.id, element: folder, bar: folder };
	}

	static onDragOver(event) {
		const target = EventListener.resolveDropFolder(event);
		if (!target || gDragIds.has(target.id)) {
			EventListener.clearDropTargets();
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		EventListener.setDropTarget(target);
	}

	static onDragLeave(event) {
		const target = EventListener.resolveDropFolder(event);
		if (!target) { return; }
		if (event.relatedTarget && target.element.contains(event.relatedTarget)) { return; }
		EventListener.clearDropTargets();
	}

	static onDrop(event) {
		if (isLocalActionBusy()) {
			EventListener.onDragEnd();
			return;
		}
		const target = EventListener.resolveDropFolder(event);
		EventListener.clearDropTargets();
		if (!target || gDragIds.size === 0 || gDragIds.has(target.id)) { return; }
		event.preventDefault();

		const ids = [...gDragIds];
		gDragIds = new Set();
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.moveItems",
			ids,
			targetFolderId: target.id,
		});
	}

	static clearDropTargets() {
		for (const element of document.querySelectorAll(
			".folder-item.drop-target, .folder-group.drop-target"
		)) {
			element.classList.remove("drop-target");
		}
	}

	/** Highlight the whole recursive group and its bar; flat cards highlight themselves. */
	static setDropTarget(target) {
		if (target.element.classList.contains("drop-target")
			&& (!target.bar || target.bar === target.element
				|| target.bar.classList.contains("drop-target"))) {
			return;
		}
		EventListener.clearDropTargets();
		target.element.classList.add("drop-target");
		if (target.bar && target.bar !== target.element) {
			target.bar.classList.add("drop-target");
		}
	}

	/* ------------------------------ metadata tooltip ------------------------------ */

	static onContentMouseOver(event) {
		const tooltip = event.target.closest(".tooltip");
		if (!tooltip) { return; }
		if (event.relatedTarget && tooltip.contains(event.relatedTarget)) { return; }
		const image = tooltip.querySelector("img.image");
		const text = tooltip.querySelector(".tooltip-text");
		EventListener.requestFolderCounts(tooltip);
		if (!text || !tooltip.dataset.meta) { return; }
		text.textContent = EventListener.formatMetadata(
			tooltip.dataset.meta,
			image,
			tooltip.dataset.name || "",
			tooltip.dataset.kind || "file",
		);
	}

	/**
	 * Ask the extension how many direct children a folder has the first time
	 * its card is hovered. The answer is merged into the hover card when it
	 * arrives (DOMManager.applyFolderCounts), so scrolling costs nothing.
	 */
	static requestFolderCounts(tooltip) {
		if (tooltip.dataset.kind !== "folder") { return; }
		const id = tooltip.dataset.id;
		if (!id || gFolderCountRequests.has(id)) { return; }
		const meta = gItemMeta.get(id);
		if (meta && Number.isFinite(meta.folderCount)) { return; }
		gFolderCountRequests.add(id);
		vscode.postMessage({ command: "POST.gallery.requestFolderCounts", id });
	}

	static onContentMouseOut(event) {
		const tooltip = event.target.closest(".tooltip");
		if (!tooltip) { return; }
		if (event.relatedTarget && tooltip.contains(event.relatedTarget)) { return; }
		const text = tooltip.querySelector(".tooltip-text");
		if (text) { text.textContent = ""; }
	}

	static formatMetadata(metadata, image, name = "", kind = "file") {
		const data = JSON.parse(metadata);
		const isFolder = kind === "folder";
		// The card may clamp long names to two lines; the hover text always
		// shows the complete file/folder name.
		const lines = name ? [name, ""] : [];
		const typeLine = tr(
			"webview.meta.type",
			isFolder ? tr("webview.meta.folder") : (data.ext || "—"),
		);
		// Read the dimensions cached by the image observer instead of
		// naturalWidth/naturalHeight: while the thumbnail is still loading (or
		// has failed) those report the placeholder's 150x150 / 0x0 size.
		const naturalSize = kind === "image" && image && image.dataset
			? image.dataset.naturalSize || ""
			: "";
		// Folder counts arrive asynchronously after the first hover; absent
		// until the extension answers, so the row is simply omitted.
		const containsText = isFolder
			&& Number.isFinite(data.folderCount) && Number.isFinite(data.fileCount)
			? tr(
				"webview.meta.contains",
				tr(
					data.folderCount === 1
						? "webview.status.folderOne" : "webview.status.folderOther",
					data.folderCount,
				),
				tr(
					data.fileCount === 1
						? "webview.status.fileOne" : "webview.status.fileOther",
					data.fileCount,
				),
			)
			: "";

		let sizeString;
		if (!data.size || data.size <= 0) {
			sizeString = tr("webview.meta.zeroBytes");
		} else {
			const power = Math.floor(Math.log(data.size) / Math.log(1024));
			const unit = ["bytes", "kB", "MB", "GB", "TB", "PB"][power] || "bytes";
			sizeString = (data.size / Math.pow(1024, power)).toFixed(2) + " " + unit;
		}

		// Metadata streams in after the first paint; do not show bogus
		// "0 bytes / 1970" values before the first stat batch arrives.
		if (!data.size && !data.mtime && !data.ctime) {
			if (naturalSize) {
				lines.push(tr("webview.meta.dimensions", naturalSize));
			}
			lines.push(typeLine);
			if (isFolder && data.path) {
				lines.push(tr("webview.meta.location", data.path));
			}
			if (containsText) {
				lines.push(containsText);
			}
			return lines.join("\n");
		}

		const dateOptions = {
			year: "numeric",
			month: "long",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		};
		const modified = new Date(data.mtime).toLocaleString(FEXP_LOCALE, dateOptions);
		const created = new Date(data.ctime).toLocaleString(FEXP_LOCALE, dateOptions);

		if (isFolder) {
			lines.push(typeLine);
			if (data.path) {
				lines.push(tr("webview.meta.location", data.path));
			}
			if (containsText) {
				lines.push(containsText);
			}
			lines.push(
				tr("webview.meta.modified", modified),
				tr("webview.meta.created", created),
			);
			return lines.join("\n");
		}

		if (naturalSize) {
			lines.push(tr("webview.meta.dimensions", naturalSize));
		}
		lines.push(
			typeLine,
			tr("webview.meta.size", sizeString),
			tr("webview.meta.modified", modified),
			tr("webview.meta.created", created),
		);
		return lines.join("\n");
	}

	/* ------------------------------ search ------------------------------ */

	static onSearchInput() {
		if (gSearchTimer) { clearTimeout(gSearchTimer); }
		if (gSearchComposing) {
			gSearchTimer = null;
			return;
		}
		gSearchTimer = setTimeout(() => {
			gSearchTimer = null;
			const input = document.querySelector(".toolbar .search-input");
			if (!input) { return; }
			vscode.postMessage({ command: "POST.gallery.setSearch", query: input.value });
		}, 180);
	}

	static onSearchKeyDown(event) {
		// Enter confirming an IME candidate also fires keydown.
		if (event.isComposing || event.keyCode === 229) { return; }
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			const input = event.target;
			if (!input || typeof input.value !== "string") { return; }
			const hadValue = input.value.length > 0;
			input.value = "";
			DOMManager.commitSearch();
			if (!hadValue) { input.blur(); }
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			DOMManager.commitSearch();
			if (event.target && event.target.blur) { event.target.blur(); }
		}
	}

	static focusSearch() {
		const input = document.querySelector(".toolbar .search-input");
		if (!input) { return; }
		input.focus();
		input.select();
	}

	/* ------------------------------ toolbar actions ------------------------------ */

	static onDropdownChange() {
		const valueName = document.querySelector(".toolbar .dropdown").value;
		EventListener.requestSort(valueName, gSort.ascending);
	}

	static onSortOrderClick() {
		EventListener.requestSort(gSort.valueName, !gSort.ascending);
	}

	static onHeaderClick(event) {
		const column = event.target.closest(".list-header .sortable");
		if (!column) { return; }
		const valueName = column.dataset.sort;
		const ascending = valueName === gSort.valueName ? !gSort.ascending : true;
		EventListener.requestSort(valueName, ascending);
	}

	static requestSort(valueName, ascending) {
		gSort = { valueName, ascending };
		DOMManager.updateToolbar();
		vscode.postMessage({
			command: "POST.gallery.requestSort",
			valueName,
			ascending,
		});
	}

	static setViewMode(viewMode) {
		if (viewMode === gViewMode) { return; }
		DOMManager.setLoading(true);
		vscode.postMessage({
			command: "POST.gallery.setViewMode",
			viewMode,
		});
	}

	static regenerateThumbnails() {
		if (gRegeneratingThumbnails) { return; }
		if (!gView || !gView.thumbnails || !gView.thumbnails.enabled) { return; }
		gRegeneratingThumbnails = true;
		DOMManager.updateRegenerateThumbnailsButton();
		DOMManager.setLoading(true);
		vscode.postMessage({ command: "POST.gallery.regenerateThumbnails" });
	}

	/* ------------------------------ context menu ------------------------------ */

	/**
	 * Multi-item path copies follow view order, not the order items happened
	 * to be selected. The complete model is used so a selection inside a
	 * collapsed recursive group keeps its place. Ids outside the model
	 * (recursive group headers) go last.
	 */
	static orderIdsForCopy(ids) {
		if (ids.length === 0) { return []; }
		const wanted = new Set(ids);
		const ordered = [];
		const collect = id => {
			if (!wanted.delete(id)) { return false; }
			ordered.push(id);
			return wanted.size === 0;
		};
		if (gView && gView.viewMode === "recursive") {
			outer: for (const group of gView.groups) {
				for (const id of group.imageIds) {
					if (collect(id)) { break outer; }
				}
			}
		} else if (gView) {
			for (const id of gFlatIds) {
				if (collect(id)) { break; }
			}
		}
		// Ids outside the model (recursive group headers) keep their click order.
		if (wanted.size > 0) {
			for (const id of ids) { collect(id); }
		}
		return ordered;
	}

	static onContentContextMenu(event) {
		event.preventDefault();
		const folderItem = event.target.closest(".folder-item[data-kind='folder']");
		const group = event.target.closest(".folder-group");
		const item = event.target.closest(".gallery-item");
		const contextId = folderItem
			? folderItem.dataset.id
			: (item ? item.dataset.id : undefined);
		// Paste into the clicked folder/group (a file in Recursive view belongs
		// to its group), otherwise into the current root.
		const targetFolderId = folderItem
			? folderItem.dataset.id
			: (group ? group.dataset.id : undefined);

		// Right-clicking an unselected item acts on that item; right-clicking
		// a selected item (or empty space) acts on the whole selection.
		let ids;
		if (contextId && gSelection.has(contextId)) {
			ids = [...gSelection];
		} else if (contextId) {
			ids = [contextId];
		} else {
			ids = [...gSelection];
		}
		const revealId = contextId !== undefined
			? contextId
			: (gSelection.size === 1 ? [...gSelection][0] : undefined);
		const copyIds = EventListener.orderIdsForCopy(ids);
		// In Recursive view, files directly under the root form a group bar
		// whose folder is the open root itself; deleting it would wipe the
		// gallery root, so the menu disables Delete there (the extension
		// refuses it as well).
		const rootGroupContext = gViewMode === "recursive"
			&& folderItem !== null
			&& sameDisplayedFolderPath(folderItem.dataset.path, gRoot.path);

		showContextMenu(event.clientX, event.clientY, [
			{
				label: tr("webview.menu.cut"),
				disabled: ids.length === 0 || rootGroupContext,
				action: () => EventListener.cutItems(ids),
			},
			{
				label: tr("webview.menu.copy"),
				disabled: ids.length === 0 || rootGroupContext,
				action: () => EventListener.copyItems(ids),
			},
			{
				label: tr("webview.menu.paste"),
				command: "paste",
				getDisabled: () => gClipboard.count === 0 || gOperationBusy
					|| gPastePending || gPasteActive,
				// An empty-space menu has no explicit target: wait for an
				// in-flight navigation just like the keyboard shortcut.
				action: () => EventListener.pasteItems(
					targetFolderId,
					targetFolderId === undefined,
				),
			},
			{
				label: tr("webview.menu.moveToFolder"),
				getDisabled: () => ids.length === 0 || rootGroupContext || gOperationBusy
					|| gPastePending,
				action: () => EventListener.moveToFolder(ids),
			},
			{
				label: tr("webview.menu.rename"),
				// Rename acts on one entry: the right-clicked item/folder, or
				// the single selected item when the menu was opened on empty space.
				getDisabled: () => revealId === undefined || gOperationBusy || gPastePending,
				action: () => EventListener.renameItem(revealId),
			},
			{
				label: tr("webview.menu.delete"),
				getDisabled: () => ids.length === 0 || rootGroupContext || gOperationBusy
					|| gPastePending,
				action: () => EventListener.deleteItems(ids),
			},
			{ separator: true },
			{
				label: tr("webview.menu.copyPath"),
				disabled: copyIds.length === 0,
				action: () => EventListener.copyPaths(copyIds, false),
			},
			{
				label: tr("webview.menu.copyRelativePath"),
				disabled: copyIds.length === 0,
				action: () => EventListener.copyPaths(copyIds, true),
			},
			{ separator: true },
			{
				label: tr("webview.menu.reveal"),
				disabled: revealId === undefined,
				action: () => EventListener.revealItem(revealId),
			},
			{ separator: true },
			{
				label: tr("webview.menu.newFolder"),
				getDisabled: () => isLocalActionBusy(),
				action: () => EventListener.createFolder(targetFolderId),
			},
		]);
		// Keyboard Cut/Copy/Paste while this menu is open acts on what the menu
		// shows (the right-clicked item/folder), not the background selection.
		gContextMenuTargets = { ids, targetFolderId, rootGroup: rootGroupContext };
	}

	static cutItems(ids) {
		if (!Array.isArray(ids) || ids.length === 0) { return; }
		// Optimistic count so an immediate Ctrl/Cmd+V does not race the
		// asynchronous clipboardState round-trip (the host may be remote), and
		// optimistic dimming so a Cut has immediate visual feedback.
		gClipboard = { count: ids.length, isCut: true };
		DOMManager.applyClipboardState({ count: ids.length, isCut: true, ids });
		vscode.postMessage({ command: "POST.gallery.cutItems", ids });
	}

	static copyItems(ids) {
		if (!Array.isArray(ids) || ids.length === 0) { return; }
		gClipboard = { count: ids.length, isCut: false };
		// A Copy replaces any previous Cut, so clear the dimmed state now.
		DOMManager.applyClipboardState({ count: ids.length, isCut: false, ids: [] });
		vscode.postMessage({ command: "POST.gallery.copyItems", ids });
	}

	static pasteItems(targetFolderId, settleNavigation = false) {
		if (gOperationBusy || gPastePending || gPasteActive) { return; }
		// Every paste stays busy until the extension confirms pasteDone; an
		// explicit-target paste must not be cleared by an unrelated responseView.
		gPastePending = true;
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.pasteItems",
			targetFolderId,
			// Keyboard paste has no explicit target; the extension waits for
			// an in-flight navigation to commit before using the current root.
			settleNavigation: settleNavigation === true,
		});
	}

	static revealItem(itemId) {
		if (typeof itemId !== "string" || itemId.length === 0) { return; }
		vscode.postMessage({
			command: "POST.gallery.revealItem",
			itemId,
		});
	}

	static copyPaths(ids, relative) {
		if (!Array.isArray(ids) || ids.length === 0) { return; }
		vscode.postMessage({
			command: "POST.gallery.copyPaths",
			ids,
			relative: relative === true,
		});
	}

	static renameItem(itemId) {
		if (isLocalActionBusy()) { return; }
		if (typeof itemId !== "string" || itemId.length === 0) { return; }
		// Keep the spinner visible while the input box is open and the rename
		// is running; metadata batches must not clear it.
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.renameItem",
			itemId,
		});
	}

	static moveToFolder(ids) {
		if (isLocalActionBusy()) { return; }
		if (!Array.isArray(ids) || ids.length === 0) { return; }
		// The extension shows a folder picker/path prompt; keep the progress
		// indicator up until it resolves (responseError clears it on cancel).
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.moveToFolder",
			ids,
		});
	}

	static createFolder(parentFolderId) {
		if (isLocalActionBusy()) { return; }
		// Keep the spinner visible while the input box is open and the folder
		// is being created; metadata batches must not clear it.
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.createFolder",
			parentFolderId,
		});
	}

	static onPathClick() {
		DOMManager.startPathEdit();
	}

	static onPathKeyDown(event) {
		// Enter confirming an IME candidate also fires keydown; never commit or
		// cancel the edit while a composition is in progress.
		if (event.isComposing || event.keyCode === 229) { return; }
		if (!gPathEditing) {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				DOMManager.startPathEdit();
			}
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			DOMManager.commitPathEdit();
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			DOMManager.cancelPathEdit();
		}
	}

	static onPathBlur() {
		// Dragging across the idle path text creates a native selection without
		// entering edit mode; drop it so it cannot hijack Ctrl/Cmd+C later.
		EventListener.clearTextSelection();
		if (!gPathEditing) { return; }
		DOMManager.endPathEdit(true);
	}

	static onPathPaste(event) {
		if (!gPathEditing) { return; }
		event.preventDefault();
		const clipboard = event.clipboardData || window.clipboardData;
		const text = clipboard ? clipboard.getData("text") : "";
		document.execCommand("insertText", false, text.replace(/[\r\n]+/g, ""));
	}

	static navigateUp() {
		if (!gRoot.canGoUp) { return; }
		DOMManager.setLoading(true);
		vscode.postMessage({ command: "POST.gallery.navigateUp" });
	}

	static navigate(folderId) {
		DOMManager.setLoading(true);
		vscode.postMessage({
			command: "POST.gallery.navigate",
			folderId,
		});
	}

	static openImageViewer(itemId, preview = false) {
		vscode.postMessage({
			command: "POST.gallery.openImageViewer",
			itemId,
			preview,
		});
	}

	static deleteItems(ids) {
		if (isLocalActionBusy()) { return; }
		if (!Array.isArray(ids) || ids.length === 0) { return; }
		// Show progress right away: the confirmation dialog and the delete
		// round-trips can take a moment on remote file systems. Background
		// metadata batches must not hide this spinner (see renderLoading).
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.deleteItems",
			ids,
		});
	}

	static deleteSelection() {
		if (gSelection.size === 0) { return; }
		EventListener.deleteItems([...gSelection]);
	}

	static onKeyDown(event) {
		const target = event.target;
		const inEditable = target && target.closest
			&& target.closest("input, textarea, .current-path, [contenteditable='true']");
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
			// Never discard an in-progress path edit by stealing focus.
			if (inEditable) { return; }
			event.preventDefault();
			EventListener.focusSearch();
			return;
		}
		// Ctrl/Cmd+A must select items even when focus sits on a toolbar
		// button or the idle path box; only a real text field keeps the
		// browser's native select-all (e.g. the search box or an edited path).
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
			// VS Code's webview host forwards keydown to the workbench and
			// re-runs its own selectAll (execCommand on the whole document)
			// after this handler, even when preventDefault() was called.
			// Stop the bubble before it reaches the host's window listener;
			// a focused text field then keeps the browser's local select-all.
			event.stopPropagation();
			const inTextField = target && (target.isContentEditable
				|| (target.closest && target.closest("input, textarea")));
			if (inTextField) { return; }
			event.preventDefault();
			EventListener.selectAll();
			return;
		}
		// Cut / Copy / Paste mirror the context menu. Text fields keep the
		// browser's native clipboard handling, and a native text selection
		// (a dragged-over file name) keeps the native copy so its text still
		// reaches the system clipboard.
		if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
			// Trust the typed character when it is a Latin letter (Dvorak /
			// Workman users get the key they actually pressed) and use the
			// physical code only for non-Latin layouts, where Ctrl+C reports a
			// Cyrillic/Greek/Hebrew character but is still the copy shortcut.
			const typedKey = (event.key || "").toLowerCase();
			const latinLetter = typedKey.length === 1
				&& typedKey >= "a" && typedKey <= "z";
			const clipboardKey = latinLetter ? typedKey
				: event.code === "KeyX" ? "x"
				: event.code === "KeyC" ? "c"
				: event.code === "KeyV" ? "v"
				: "";
			if (clipboardKey === "x" || clipboardKey === "c" || clipboardKey === "v") {
				const inTextField = target && (target.isContentEditable
					|| (target.closest && target.closest("input, textarea")));
				if (!inTextField) {
					// Auto-repeat would fire a second paste once the first one
					// finishes and clears gOperationBusy.
					if (event.repeat) {
						event.stopPropagation();
						event.preventDefault();
						return;
					}
					// Keyboard shortcuts act on what an open menu shows (the
					// right-clicked item/folder), so capture its targets before
					// any text-selection bail-out and before dismissing it.
					const menuTargets = gContextMenuElement ? gContextMenuTargets : null;
					const textSelection = window.getSelection();
					const hasTextSelection = textSelection
						&& !textSelection.isCollapsed
						&& textSelection.toString().length > 0;
					// Outside a menu, Ctrl+C yields to a copyable text selection:
					// copying a name is the documented text gesture, while a
					// native cut of non-editable text does nothing (Ctrl+X
					// always cuts items). With a menu open, the shortcut follows
					// the menu's snapshot instead.
					if (!menuTargets && clipboardKey === "c" && hasTextSelection
						&& EventListener.selectionIsCopyableText(textSelection)) {
						return;
					}
					// VS Code's webview host forwards keydown to the workbench;
					// stop the bubble so its clipboard commands do not run on
					// top of ours (same reason as Ctrl/Cmd+A).
					event.stopPropagation();
					event.preventDefault();
					if (gContextMenuElement) { hideContextMenu(); }
					if (clipboardKey === "x") {
						const ids = menuTargets
							? (menuTargets.rootGroup ? [] : menuTargets.ids)
							: [...gSelection];
						if (ids.length > 0) { EventListener.cutItems(ids); }
					} else if (clipboardKey === "c") {
						const ids = menuTargets
							? (menuTargets.rootGroup ? [] : menuTargets.ids)
							: [...gSelection];
						if (ids.length > 0) { EventListener.copyItems(ids); }
					} else if (gClipboard.count > 0 && !gOperationBusy && !gPastePending
						&& !gPasteActive) {
						// Without an explicit folder target, paste into the
						// folder currently open in the gallery. The extension
						// waits for an in-flight navigation before resolving
						// that root, so a mid-scan paste still lands in the
						// folder the user navigated to. A menu opened on empty
						// space has no target and takes the same path.
						const pasteTarget = menuTargets
							? menuTargets.targetFolderId
							: undefined;
						EventListener.pasteItems(pasteTarget, pasteTarget === undefined);
					}
					return;
				}
			}
		}
		// Plain arrows move the selection like Explorer. Modified arrows stay
		// available for shortcuts (Alt/Cmd+Up navigates to the parent folder).
		// Text fields and the path editor keep their native caret movement, and
		// an open context menu handles its own Up/Down focus.
		if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
			&& !(target && target.closest && target.closest(
				"input, select, textarea, .current-path, [contenteditable='true'], .context-menu"
			))) {
			const direction = event.key === "ArrowLeft" ? "left"
				: event.key === "ArrowRight" ? "right"
				: event.key === "ArrowUp" ? "up"
				: event.key === "ArrowDown" ? "down" : "";
			if (direction) {
				// Keep the host from also scrolling/consuming the key.
				event.stopPropagation();
				event.preventDefault();
				EventListener.moveSelection(direction);
				return;
			}
		}

		if (target && target.closest
			&& target.closest("button, a, input, select, textarea, .current-path, [contenteditable='true']")) {
			return;
		}

		if (event.key === "F2") {
			event.preventDefault();
			if (isLocalActionBusy()) { return; }
			if (gSelection.size === 1) {
				EventListener.renameItem([...gSelection][0]);
			}
			return;
		}

		const deleteKey = event.key === "Delete" || (isMac && event.key === "Backspace" && !event.metaKey);
		if (deleteKey) {
			if (isLocalActionBusy()) {
				event.preventDefault();
				return;
			}
			if (gSelection.size > 0) {
				event.preventDefault();
				EventListener.deleteSelection();
			}
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			DOMManager.setSelection(new Set());
			gAnchorId = null;
			return;
		}
		const upKey = (!isMac && event.key === "Backspace")
			|| (event.altKey && event.key === "ArrowUp")
			|| (isMac && event.metaKey && event.key === "ArrowUp");
		if (upKey) {
			event.preventDefault();
			EventListener.navigateUp();
			return;
		}
		if (event.key === "Enter" && gSelection.size === 1) {
			event.preventDefault();
			const itemId = [...gSelection][0];
			if (gFolderSet.has(itemId)) {
				EventListener.navigate(itemId);
			} else if (gImageSet.has(itemId)) {
				EventListener.openImageViewer(itemId);
			}
		}
	}
}

(function () {
	init();
}());
