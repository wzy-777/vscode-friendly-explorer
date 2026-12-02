const vscode = acquireVsCodeApi();

let gFolders = {}; // { folderId: { element } }
let gImages = {}; // { imageId: { element } }
let gGroups = {}; // recursive view: { groupId: { section, bar, grid } }
let gCollapsedGroups = new Set();
let gRoot = { name: "", path: "", displayPath: "", canGoUp: false };
let gSort = { valueName: "name", ascending: true };
let gViewMode = "grid";
let gLastViewMode = "grid";
let gGeneration = 0;
let gSelection = new Set();
let gAnchorId = null;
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
let gContextMenuElement = null;

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const BATCH_PARSE_THRESHOLD = 20;

const galleryDateFormatter = new Intl.DateTimeFormat(undefined, {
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

/* ------------------------------ context menu ------------------------------ */

function hideContextMenu() {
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

	for (const item of items) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "context-menu-item";
		button.setAttribute("role", "menuitem");
		button.textContent = item.label;
		button.addEventListener("click", () => {
			hideContextMenu();
			item.action();
		});
		menu.appendChild(button);
	}

	menu.addEventListener("keydown", event => {
		const buttons = [...menu.querySelectorAll(".context-menu-item")];
		const index = buttons.indexOf(document.activeElement);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			hideContextMenu();
			return;
		}
		if (event.key === "ArrowDown") {
			event.preventDefault();
			buttons[(index + 1) % buttons.length].focus();
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			buttons[(index - 1 + buttons.length) % buttons.length].focus();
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
	const first = menu.querySelector(".context-menu-item");
	if (first) { first.focus(); }
}

/** Refresh the metadata tooltip if the card is hovered while its image settles. */
function refreshTooltip(image) {
	const card = image.closest(".tooltip");
	if (!card || !card.matches(":hover")) { return; }
	const text = card.querySelector(".tooltip-text");
	if (!text || !card.dataset.meta) { return; }
	text.textContent = EventListener.formatMetadata(
		card.dataset.meta,
		image,
		card.dataset.name || "",
		card.dataset.kind === "image",
	);
}

const imageObserver = new IntersectionObserver(
	(entries, observer) => {
		entries.forEach(entry => {
			if (!entry.isIntersecting) { return; }
			const image = entry.target;
			observer.unobserve(image);
			const realSrc = image.dataset.src;
			if (realSrc) {
				// Keep the placeholder URL so a failed real image can fall back
				// to it instead of showing the browser's broken-image icon.
				if (!image.dataset.placeholder) {
					image.dataset.placeholder = image.getAttribute("src") || "";
				}
				// Remember that a request has started: reloadImage must restart
				// it if a changed:true metadata batch arrives mid-load.
				image.dataset.loading = "1";
				image.dataset.real = "1";
				image.src = realSrc;
			}
			image.onload = () => {
				delete image.dataset.loading;
				// Only the real image's dimensions are meaningful here; the
				// 150x150 placeholder must not leak into the metadata tooltip.
				if (image.dataset.real === "1") {
					image.dataset.naturalSize = `${image.naturalWidth} x ${image.naturalHeight}`;
					delete image.dataset.failed;
				}
				image.classList.remove("unloaded");
				image.classList.add("loaded");
				refreshTooltip(image);
			};
			image.onerror = () => {
				delete image.dataset.loading;
				delete image.dataset.naturalSize;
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
			};
		});
	},
	{ rootMargin: "400px 0px", threshold: 0 },
);

function init() {
	initMessageListeners();
	EventListener.addAll();
	DOMManager.requestContentDOMs();
}

function initMessageListeners() {
	window.addEventListener("message", event => {
		const message = event.data;
		if (!message) { return; }
		switch (message.command) {
			case "POST.gallery.responseContentDOMs":
				DOMManager.updateGlobalDoms(message);
				break;
			case "POST.gallery.responseMetadata":
				DOMManager.applyMetadata(message);
				break;
			case "POST.gallery.responseOrder":
				DOMManager.applyOrder(message);
				break;
			case "POST.gallery.responseError":
				DOMManager.handleError(message);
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

	/** Parse many fragments at once; the browser parser handles a whole batch faster than N template calls. */
	static parseHTMLList(htmlList) {
		if (htmlList.length === 0) { return []; }
		if (htmlList.length < BATCH_PARSE_THRESHOLD) {
			return htmlList.map(html => DOMManager.htmlToDOM(html));
		}
		const template = document.createElement("template");
		template.innerHTML = htmlList.join("\n");
		return Array.from(template.content.children);
	}

	static release(element) {
		if (!element) { return; }
		EventListener.unobserveImages(element);
		element.remove();
	}

	static setChildren(parent, elements) {
		const fragment = document.createDocumentFragment();
		for (const element of elements) {
			fragment.appendChild(element);
		}
		parent.replaceChildren(fragment);
	}

	static requestContentDOMs() {
		DOMManager.setLoading(true);
		vscode.postMessage({
			command: "POST.gallery.requestContentDOMs",
		});
	}

	static renderLoading() {
		const status = document.querySelector(".toolbar .loading-status");
		if (!status) { return; }
		status.hidden = !(gScanLoading || gOperationBusy || gPathPending);
	}

	static setLoading(loading) {
		gScanLoading = loading;
		DOMManager.renderLoading();
	}

	/** Keep the spinner visible across background stat/content messages. */
	static beginOperation() {
		gOperationBusy = true;
		DOMManager.renderLoading();
	}

	static endOperation() {
		gOperationBusy = false;
		DOMManager.renderLoading();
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
	}

	static updateGlobalDoms(message) {
		const content = JSON.parse(message.content);
		if (typeof content.generation === "number") { gGeneration = content.generation; }
		hideContextMenu();
		// Only the matching path response ends a go-to-path request; an
		// unrelated re-render must not rewrite the box or hide the spinner.
		DOMManager.clearPathPending(content.pathRequestId);
		DOMManager.endOperation();
		DOMManager.setLoading(false);

		const rootChanged = gRoot.path !== content.root.path;
		const modeChanged = content.viewMode !== gLastViewMode;
		gLastViewMode = content.viewMode;
		gViewMode = content.viewMode;
		gRoot = content.root;
		gSort = content.sort;

		// Reset collapse state before sync so reused group sections are expanded
		// in the new directory (in the old code the set was cleared afterwards,
		// leaving the sections visually collapsed).
		if (rootChanged) { gCollapsedGroups.clear(); }

		const contentElement = document.querySelector(".gallery-content");
		let elements;
		let emptyText;
		if (gViewMode === "recursive") {
			if (modeChanged) { gFolders = {}; }
			elements = DOMManager.syncRecursive(content, modeChanged);
			contentElement.classList.remove("grid-view", "list-view");
			contentElement.classList.add("recursive-view");
			emptyText = "No files found in this folder tree.";
		} else {
			if (modeChanged) { gGroups = {}; }
			elements = DOMManager.syncFlat(content, modeChanged);
			contentElement.classList.toggle("grid-view", gViewMode === "grid");
			contentElement.classList.toggle("list-view", gViewMode === "list");
			contentElement.classList.remove("recursive-view");
			emptyText = "No files or subfolders found in this folder.";
		}

		if (elements.length === 0) {
			const empty = document.createElement("p");
			empty.className = "empty";
			empty.textContent = emptyText;
			contentElement.replaceChildren(empty);
		} else {
			DOMManager.setChildren(contentElement, elements);
		}

		if (rootChanged) {
			window.scrollTo(0, 0);
		}
		if (gMarquee) { gMarquee.rects = null; }

		DOMManager.pruneSelection();
		DOMManager.updateToolbar();
	}

	static syncFlat(content, modeChanged) {
		const folderIds = Object.keys(content.folders);
		const imageIds = Object.keys(content.images);
		const nextFolders = {};
		const nextImages = {};
		const queue = [];

		for (const id of folderIds) {
			const previous = gFolders[id];
			if (previous && !modeChanged) {
				nextFolders[id] = previous;
			} else {
				queue.push({
					id,
					html: content.folders[id].html,
					previous: previous || null,
					isImage: false,
					target: nextFolders,
				});
			}
		}
		for (const id of imageIds) {
			const previous = gImages[id];
			if (previous && !modeChanged) {
				nextImages[id] = previous;
			} else {
				queue.push({
					id,
					html: content.images[id].html,
					previous: previous || null,
					isImage: true,
					target: nextImages,
				});
			}
		}

		DOMManager.materialize(queue);

		for (const [id, entry] of Object.entries(gFolders)) {
			if (!nextFolders[id]) { DOMManager.release(entry.element); }
		}
		for (const [id, entry] of Object.entries(gImages)) {
			if (!nextImages[id]) { DOMManager.release(entry.element); }
		}

		gFolders = nextFolders;
		gImages = nextImages;

		const elements = [];
		for (const id of folderIds) { elements.push(nextFolders[id].element); }
		for (const id of imageIds) { elements.push(nextImages[id].element); }
		return elements;
	}

	static materialize(queue) {
		if (queue.length === 0) { return; }
		const elements = DOMManager.parseHTMLList(queue.map(item => item.html));
		queue.forEach((item, index) => {
			if (item.previous) { DOMManager.release(item.previous.element); }
			const element = elements[index];
			if (item.isImage) { EventListener.observeImages(element); }
			item.target[item.id] = { element };
		});
	}

	static syncRecursive(content, modeChanged) {
		const groupEntries = Object.entries(content.groups || {});
		const nextGroups = {};
		const nextImages = {};
		const queue = [];
		const plans = [];

		for (const [groupId, group] of groupEntries) {
			const previousGroup = gGroups[groupId];
			let section;
			let bar;
			let grid;
			if (previousGroup && !modeChanged) {
				section = previousGroup.section;
				bar = previousGroup.bar;
				grid = previousGroup.grid;
			} else {
				if (previousGroup) { DOMManager.release(previousGroup.section); }
				section = document.createElement("div");
				section.className = "folder-group";
				section.dataset.id = groupId;
				bar = DOMManager.htmlToDOM(group.barHtml);
				grid = document.createElement("div");
				grid.className = "group-grid";
				section.append(bar, grid);
			}

			const imageIds = Object.keys(group.images || {});
			for (const imageId of imageIds) {
				const previous = gImages[imageId];
				if (previous && !modeChanged) {
					nextImages[imageId] = previous;
				} else {
					queue.push({
						id: imageId,
						html: group.images[imageId].html,
						previous: previous || null,
						isImage: true,
						target: nextImages,
					});
				}
			}
			plans.push({ groupId, group, section, bar, grid, imageIds });
		}

		DOMManager.materialize(queue);

		const sections = [];
		for (const plan of plans) {
			const collapsed = gCollapsedGroups.has(plan.groupId);
			plan.section.classList.toggle("collapsed", collapsed);
			DOMManager.setBarCollapsed(plan.bar, collapsed);

			const title = plan.bar.querySelector(".folder-bar-title");
			if (title && typeof plan.group.label === "string") {
				title.textContent = plan.group.label;
			}
			const countElement = plan.bar.querySelector(".folder-bar-count");
			if (countElement) {
				const count = plan.imageIds.length;
				countElement.textContent = `${count} file${count === 1 ? "" : "s"}`;
			}

			const imageElements = plan.imageIds.map(id => nextImages[id].element);
			DOMManager.setChildren(plan.grid, imageElements);
			nextGroups[plan.groupId] = { section: plan.section, bar: plan.bar, grid: plan.grid };
			sections.push(plan.section);
		}

		for (const [groupId, entry] of Object.entries(gGroups)) {
			if (!nextGroups[groupId]) { DOMManager.release(entry.section); }
		}
		for (const [imageId, entry] of Object.entries(gImages)) {
			if (!nextImages[imageId]) { DOMManager.release(entry.element); }
		}

		gGroups = nextGroups;
		gImages = nextImages;
		return sections;
	}

	static setBarCollapsed(bar, collapsed) {
		if (!bar) { return; }
		bar.dataset.state = collapsed ? "collapsed" : "expanded";
		const arrow = bar.querySelector(".folder-arrow");
		if (arrow) {
			arrow.src = collapsed ? arrow.dataset.chevronRight : arrow.dataset.chevronDown;
		}
	}

	/** Apply batched size/time metadata without rebuilding elements. */
	static applyMetadata(message) {
		if (typeof message.generation === "number" && message.generation !== gGeneration) {
			return;
		}

		const images = message.images || {};
		for (const id of Object.keys(images)) {
			const entry = gImages[id];
			if (!entry) { continue; }
			const meta = images[id];
			// The card carries data-meta (the tooltip reads it) for images and
			// non-image files alike; only image cards have a lazy <img>.
			DOMManager.mergeCardMeta(entry.element, meta);
			const image = entry.element.querySelector("img[data-src]");
			if (image) { DOMManager.applyImageMeta(image, meta); }
			if (gViewMode === "list") {
				DOMManager.setText(entry.element, ".col-size", formatGallerySize(meta.size));
				DOMManager.setText(entry.element, ".col-mtime", formatGalleryDate(meta.mtime));
				DOMManager.setText(entry.element, ".col-ctime", formatGalleryDate(meta.ctime));
			}
		}

		const folders = message.folders || {};
		if (gViewMode === "list") {
			for (const id of Object.keys(folders)) {
				const entry = gFolders[id];
				if (!entry) { continue; }
				DOMManager.setText(entry.element, ".col-mtime", formatGalleryDate(folders[id].mtime));
				DOMManager.setText(entry.element, ".col-ctime", formatGalleryDate(folders[id].ctime));
			}
		}

		if (message.done) { DOMManager.setLoading(false); }
	}

	static mergeCardMeta(element, meta) {
		let data;
		try {
			data = JSON.parse(element.dataset.meta || "{}");
		} catch {
			data = {};
		}
		data.size = meta.size;
		data.mtime = meta.mtime;
		data.ctime = meta.ctime;
		element.dataset.meta = JSON.stringify(data);
	}

	static applyImageMeta(image, meta) {
		if (meta.changed) {
			DOMManager.reloadImage(image);
			return;
		}
		// The element may not have been observed yet; point it at the real
		// cache-busting timestamp before the image request starts.
		if (image.classList.contains("unloaded") && image.dataset.src) {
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

	/** Reorder existing elements to a new sort order without re-sending HTML. */
	static applyOrder(message) {
		if (typeof message.generation === "number" && message.generation !== gGeneration) {
			return;
		}
		if (message.viewMode !== gViewMode) { return; }
		const contentElement = document.querySelector(".gallery-content");
		const fallback = () => DOMManager.requestContentDOMs();

		if (gViewMode === "recursive") {
			const groups = Array.isArray(message.groups) ? message.groups : null;
			if (!groups) { return fallback(); }
			let imageCount = 0;
			for (const group of groups) {
				if (!gGroups[group.id]) { return fallback(); }
				for (const id of group.images) {
					if (!gImages[id]) { return fallback(); }
					imageCount++;
				}
			}
			if (groups.length !== Object.keys(gGroups).length
				|| imageCount !== Object.keys(gImages).length) {
				return fallback();
			}
			if (groups.length === 0) { return; }

			const nextGroups = {};
			const nextImages = {};
			for (const group of groups) {
				const entry = gGroups[group.id];
				const imageElements = [];
				for (const id of group.images) {
					nextImages[id] = gImages[id];
					imageElements.push(gImages[id].element);
				}
				DOMManager.setChildren(entry.grid, imageElements);
				nextGroups[group.id] = entry;
			}
			gGroups = nextGroups;
			gImages = nextImages;
			DOMManager.setChildren(contentElement, groups.map(group => nextGroups[group.id].section));
		} else {
			const folderIds = Array.isArray(message.folders) ? message.folders : [];
			const imageIds = Array.isArray(message.images) ? message.images : [];
			if (folderIds.length !== Object.keys(gFolders).length
				|| imageIds.length !== Object.keys(gImages).length) {
				return fallback();
			}
			if (folderIds.length === 0 && imageIds.length === 0) { return; }

			const nextFolders = {};
			const nextImages = {};
			for (const id of folderIds) {
				if (!gFolders[id]) { return fallback(); }
				nextFolders[id] = gFolders[id];
			}
			for (const id of imageIds) {
				if (!gImages[id]) { return fallback(); }
				nextImages[id] = gImages[id];
			}
			gFolders = nextFolders;
			gImages = nextImages;

			const elements = [];
			for (const id of folderIds) { elements.push(nextFolders[id].element); }
			for (const id of imageIds) { elements.push(nextImages[id].element); }
			DOMManager.setChildren(contentElement, elements);
		}
		if (gMarquee) { gMarquee.rects = null; }
	}

	static pruneSelection() {
		const validIds = new Set([
			...Object.keys(gFolders),
			...Object.keys(gImages),
		]);
		for (const id of [...gSelection]) {
			if (!validIds.has(id)) { gSelection.delete(id); }
		}
		if (gAnchorId && !validIds.has(gAnchorId)) { gAnchorId = null; }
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
			? `${text}\nClick to edit the folder path`
			: "Click to edit the folder path";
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

		DOMManager.updateSelectionUI();
	}

	static getCounts() {
		return {
			folders: gViewMode === "recursive"
				? Object.keys(gGroups).length
				: Object.keys(gFolders).length,
			images: Object.keys(gImages).length,
		};
	}

	static setElementSelected(id, selected) {
		const entry = gImages[id] || gFolders[id];
		if (entry) { entry.element.classList.toggle("selected", selected); }
	}

	/** Update selection by diffing against the previous set instead of scanning the DOM. */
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
	}

	static updateSelectionInfo() {
		const selectionInfo = document.querySelector(".toolbar .selection-info");
		const selectedCount = gSelection.size;
		const { folders: folderCount, images: fileCount } = DOMManager.getCounts();
		if (selectionInfo) {
			if (selectedCount > 0) {
				selectionInfo.textContent = `${selectedCount} selected`;
			} else {
				selectionInfo.textContent = [
					`${folderCount} folder${folderCount === 1 ? "" : "s"}`,
					`${fileCount} file${fileCount === 1 ? "" : "s"}`,
				].join(", ");
			}
		}
		const deleteButton = document.querySelector(".toolbar .delete-button");
		if (deleteButton) { deleteButton.disabled = selectedCount === 0; }
	}

	/** Full selection sync, used after content changes. */
	static updateSelectionUI() {
		for (const element of document.querySelectorAll(".gallery-item")) {
			element.classList.toggle("selected", gSelection.has(element.dataset.id));
		}
		DOMManager.updateSelectionInfo();
	}
}

class EventListener {
	static addAll() {
		const content = document.querySelector(".gallery-content");
		content.addEventListener("click", EventListener.onContentClick);
		content.addEventListener("click", EventListener.onFolderBarClick);
		content.addEventListener("dblclick", EventListener.onContentDoubleClick);
		content.addEventListener("mousedown", EventListener.onContentMouseDown);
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
		window.addEventListener("scroll", hideContextMenu, true);
		window.addEventListener("blur", () => {
			if (gMarquee) { EventListener.onMarqueeUp(); }
			hideContextMenu();
		});
		window.addEventListener("resize", () => {
			if (gMarquee) { gMarquee.rects = null; }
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
		}
	}

	/* ------------------------------ selection ------------------------------ */

	/** Visible items in DOM order; collapsed recursive groups are excluded. */
	static getVisibleItemElements() {
		const elements = [];
		if (gViewMode === "recursive") {
			for (const groupId of Object.keys(gGroups)) {
				if (gCollapsedGroups.has(groupId)) { continue; }
				for (const element of gGroups[groupId].grid.children) {
					elements.push(element);
				}
			}
			return elements;
		}
		for (const entry of Object.values(gFolders)) { elements.push(entry.element); }
		for (const entry of Object.values(gImages)) { elements.push(entry.element); }
		return elements;
	}

	static getItemOrder() {
		return EventListener.getVisibleItemElements().map(element => element.dataset.id);
	}

	static onContentClick(event) {
		if (Date.now() < gSuppressClickUntil) {
			gSuppressClickUntil = 0;
			return;
		}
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
			const order = EventListener.getItemOrder();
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
		const collapsed = !gCollapsedGroups.has(groupId);
		if (collapsed) { gCollapsedGroups.add(groupId); }
		else { gCollapsedGroups.delete(groupId); }
		section.classList.toggle("collapsed", collapsed);
		DOMManager.setBarCollapsed(bar, collapsed);
		if (gMarquee) { gMarquee.rects = null; }
	}

	static setAllGroupsCollapsed(collapsed) {
		for (const [groupId, entry] of Object.entries(gGroups)) {
			if (collapsed) { gCollapsedGroups.add(groupId); }
			else { gCollapsedGroups.delete(groupId); }
			entry.section.classList.toggle("collapsed", collapsed);
			DOMManager.setBarCollapsed(entry.bar, collapsed);
		}
		if (gMarquee) { gMarquee.rects = null; }
	}

	static onContentDoubleClick(event) {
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
		if (event.target.closest(".gallery-item")) { return; }
		if (event.target.closest("button, input, select, textarea, a")) { return; }
		EventListener.startMarquee(event);
	}

	static startMarquee(event) {
		const additive = event.ctrlKey || event.metaKey;
		if (!additive) {
			DOMManager.setSelection(new Set());
			gAnchorId = null;
		}

		const element = document.createElement("div");
		element.className = "marquee";
		document.body.appendChild(element);

		gMarquee = {
			startX: event.clientX,
			startY: event.clientY,
			lastX: event.clientX,
			lastY: event.clientY,
			additive,
			initial: additive ? new Set(gSelection) : new Set(),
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
		EventListener.updateMarquee();
	}

	/** Measure item rectangles once in document coordinates, then reuse them. */
	static measureItemRects() {
		const scrollX = window.scrollX;
		const scrollY = window.scrollY;
		const rects = [];
		for (const element of EventListener.getVisibleItemElements()) {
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

		const clientX1 = Math.min(gMarquee.startX, gMarquee.lastX);
		const clientX2 = Math.max(gMarquee.startX, gMarquee.lastX);
		const clientY1 = Math.min(gMarquee.startY, gMarquee.lastY);
		const clientY2 = Math.max(gMarquee.startY, gMarquee.lastY);

		const element = gMarquee.element;
		element.style.left = `${clientX1}px`;
		element.style.top = `${clientY1}px`;
		element.style.width = `${clientX2 - clientX1}px`;
		element.style.height = `${clientY2 - clientY1}px`;

		const scrollX = window.scrollX;
		const scrollY = window.scrollY;
		const x1 = clientX1 + scrollX;
		const x2 = clientX2 + scrollX;
		const y1 = clientY1 + scrollY;
		const y2 = clientY2 + scrollY;

		const selection = new Set(gMarquee.initial);
		for (const rect of gMarquee.rects) {
			if (rect.right >= x1 && rect.left <= x2
				&& rect.bottom >= y1 && rect.top <= y2) {
				selection.add(rect.id);
			}
		}
		DOMManager.setSelection(selection);
	}

	static onMarqueeUp() {
		if (!gMarquee) { return; }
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
	}

	static selectAll() {
		DOMManager.setSelection(new Set(EventListener.getItemOrder()));
		gAnchorId = null;
	}

	/* ------------------------------ drag & drop ------------------------------ */

	static onDragStart(event) {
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

	static onDragOver(event) {
		const folder = event.target.closest(".folder-item");
		if (!folder || gDragIds.has(folder.dataset.id)) {
			EventListener.clearDropTargets();
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
		EventListener.setDropTarget(folder);
	}

	static onDragLeave(event) {
		const folder = event.target.closest(".folder-item");
		if (!folder) { return; }
		if (event.relatedTarget && folder.contains(event.relatedTarget)) { return; }
		folder.classList.remove("drop-target");
	}

	static onDrop(event) {
		const folder = event.target.closest(".folder-item");
		EventListener.clearDropTargets();
		if (!folder || gDragIds.size === 0 || gDragIds.has(folder.dataset.id)) { return; }
		event.preventDefault();

		const ids = [...gDragIds];
		gDragIds = new Set();
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.moveItems",
			ids,
			targetFolderId: folder.dataset.id,
		});
	}

	static clearDropTargets() {
		for (const element of document.querySelectorAll(".folder-item.drop-target")) {
			element.classList.remove("drop-target");
		}
	}

	static setDropTarget(folder) {
		for (const element of document.querySelectorAll(".folder-item.drop-target")) {
			if (element !== folder) { element.classList.remove("drop-target"); }
		}
		folder.classList.add("drop-target");
	}

	/* ------------------------------ metadata tooltip ------------------------------ */

	static onContentMouseOver(event) {
		const tooltip = event.target.closest(".tooltip");
		if (!tooltip) { return; }
		if (event.relatedTarget && tooltip.contains(event.relatedTarget)) { return; }
		const image = tooltip.querySelector("img.image");
		const text = tooltip.querySelector(".tooltip-text");
		if (!text || !tooltip.dataset.meta) { return; }
		text.textContent = EventListener.formatMetadata(
			tooltip.dataset.meta,
			image,
			tooltip.dataset.name || "",
			tooltip.dataset.kind === "image",
		);
	}

	static onContentMouseOut(event) {
		const tooltip = event.target.closest(".tooltip");
		if (!tooltip) { return; }
		if (event.relatedTarget && tooltip.contains(event.relatedTarget)) { return; }
		const text = tooltip.querySelector(".tooltip-text");
		if (text) { text.textContent = ""; }
	}

	static formatMetadata(metadata, image, name = "", isImage = false) {
		const data = JSON.parse(metadata);
		// The card may clamp long names to two lines; the hover text always
		// shows the complete file name.
		const lines = name ? [name, ""] : [];
		const typeLine = `Type: ${data.ext || "—"}`;
		// Read the dimensions cached by the image observer instead of
		// naturalWidth/naturalHeight: while the thumbnail is still loading (or
		// has failed) those report the placeholder's 150x150 / 0x0 size.
		const naturalSize = isImage && image && image.dataset
			? image.dataset.naturalSize || ""
			: "";

		let sizeString;
		if (!data.size || data.size <= 0) {
			sizeString = "0 bytes";
		} else {
			const power = Math.floor(Math.log(data.size) / Math.log(1024));
			const unit = ["bytes", "kB", "MB", "GB", "TB", "PB"][power] || "bytes";
			sizeString = (data.size / Math.pow(1024, power)).toFixed(2) + " " + unit;
		}

		// Metadata streams in after the first paint; do not show bogus
		// "0 bytes / 1970" values before the first stat batch arrives.
		if (!data.size && !data.mtime && !data.ctime) {
			if (naturalSize) {
				lines.push(`Dimensions: ${naturalSize}`);
			}
			lines.push(typeLine);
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
		const modified = new Date(data.mtime).toLocaleString("en-US", dateOptions);
		const created = new Date(data.ctime).toLocaleString("en-US", dateOptions);

		if (naturalSize) {
			lines.push(`Dimensions: ${naturalSize}`);
		}
		lines.push(typeLine, `Size: ${sizeString}`, `Modified: ${modified}`, `Created: ${created}`);
		return lines.join("\n");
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

	/* ------------------------------ context menu ------------------------------ */

	static onContentContextMenu(event) {
		event.preventDefault();
		const folderItem = event.target.closest(".folder-item[data-kind='folder']");
		const group = event.target.closest(".folder-group");
		const parentFolderId = folderItem
			? folderItem.dataset.id
			: (group ? group.dataset.id : undefined);
		showContextMenu(event.clientX, event.clientY, [{
			label: "New Folder",
			action: () => EventListener.createFolder(parentFolderId),
		}]);
	}

	static createFolder(parentFolderId) {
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

	static deleteSelection() {
		if (gSelection.size === 0) { return; }
		// Show progress right away: the confirmation dialog and the delete
		// round-trips can take a moment on remote file systems. Background
		// metadata batches must not hide this spinner (see renderLoading).
		DOMManager.beginOperation();
		vscode.postMessage({
			command: "POST.gallery.deleteItems",
			ids: [...gSelection],
		});
	}

	static onKeyDown(event) {
		const target = event.target;
		if (target && target.closest
			&& target.closest("button, a, input, select, textarea, .current-path, [contenteditable='true']")) {
			return;
		}

		const deleteKey = event.key === "Delete" || (isMac && event.key === "Backspace" && !event.metaKey);
		if (deleteKey) {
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
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
			event.preventDefault();
			EventListener.selectAll();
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
			if (gFolders[itemId]) {
				EventListener.navigate(itemId);
			} else if (gImages[itemId]) {
				EventListener.openImageViewer(itemId);
			}
		}
	}
}

(function () {
	init();
}());
