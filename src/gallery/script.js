const vscode = acquireVsCodeApi();

let gFolders = {}; // { folderId: { element } }
let gImages = {}; // { imageId: { element } }
let gGroups = {}; // recursive view: { groupId: { section, bar, grid } }
let gCollapsedGroups = new Set();
let gRoot = { name: "", path: "", canGoUp: false };
let gSort = { valueName: "name", ascending: true };
let gViewMode = "grid";
let gLastViewMode = "grid";
let gSelection = new Set();
let gAnchorId = null;
let gDragIds = new Set();
let gMarquee = null;
let gSuppressClickUntil = 0;

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

const imageObserver = new IntersectionObserver(
	(entries, observer) => {
		entries.forEach(entry => {
			if (!entry.isIntersecting) { return; }
			const image = entry.target;
			observer.unobserve(image);
			if (image.dataset.src) {
				image.src = image.dataset.src;
			}
			image.onload = () => {
				image.classList.remove("unloaded");
				image.classList.add("loaded");
			};
			image.onerror = () => {
				image.classList.remove("unloaded");
				image.classList.add("loaded");
			};
		});
	}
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
		}
	});
}

class DOMManager {
	static htmlToDOM(html) {
		const template = document.createElement("template");
		template.innerHTML = html.trim();
		return template.content.firstChild;
	}

	static requestContentDOMs() {
		vscode.postMessage({
			command: "POST.gallery.requestContentDOMs",
		});
	}

	static updateGlobalDoms(message) {
		const content = JSON.parse(message.content);
		const rootChanged = gRoot.path !== content.root.path;
		const modeChanged = content.viewMode !== gLastViewMode;
		gLastViewMode = content.viewMode;
		gViewMode = content.viewMode;
		gRoot = content.root;
		gSort = content.sort;

		const contentElement = document.querySelector(".gallery-content");
		let elements;
		let emptyText;
		if (gViewMode === "recursive") {
			if (modeChanged) { gFolders = {}; }
			elements = DOMManager.syncRecursive(content, modeChanged);
			contentElement.classList.remove("grid-view", "list-view");
			contentElement.classList.add("recursive-view");
			emptyText = "No images found in this folder tree.";
		} else {
			if (modeChanged) { gGroups = {}; }
			DOMManager.syncFolders(content);
			DOMManager.syncImages(content, modeChanged);
			elements = [
				...Object.values(gFolders).map(entry => entry.element),
				...Object.values(gImages).map(entry => entry.element),
			];
			contentElement.classList.toggle("grid-view", gViewMode === "grid");
			contentElement.classList.toggle("list-view", gViewMode === "list");
			contentElement.classList.remove("recursive-view");
			emptyText = "No images or subfolders found in this folder.";
		}

		if (elements.length === 0) {
			const empty = document.createElement("p");
			empty.className = "empty";
			empty.textContent = emptyText;
			contentElement.replaceChildren(empty);
		} else {
			contentElement.replaceChildren(...elements);
		}

		if (rootChanged) {
			gCollapsedGroups.clear();
			window.scrollTo(0, 0);
		}

		DOMManager.pruneSelection();
		DOMManager.updateToolbar();
	}

	static syncFolders(content) {
		for (const entry of Object.values(gFolders)) {
			entry.element.remove();
		}
		gFolders = {};
		for (const [folderId, folder] of Object.entries(content.folders)) {
			gFolders[folderId] = {
				element: DOMManager.htmlToDOM(folder.html),
			};
		}
	}

	static syncImages(content, modeChanged) {
		const nextImages = {};
		for (const [imageId, image] of Object.entries(content.images)) {
			const previous = gImages[imageId];
			let element;
			if (previous && !modeChanged && image.status !== "refresh") {
				element = previous.element;
			} else {
				if (previous) { previous.element.remove(); }
				element = DOMManager.htmlToDOM(image.html);
				if (previous) {
					const imageDom = element.querySelector("img[data-src]");
					if (imageDom) {
						const separator = imageDom.dataset.src.includes("?") ? "&" : "?";
						imageDom.dataset.src += separator + "cache=" + Date.now();
					}
				}
				EventListener.observeImages(element);
			}
			nextImages[imageId] = { element };
		}

		for (const [imageId, entry] of Object.entries(gImages)) {
			if (!nextImages[imageId]) { entry.element.remove(); }
		}
		gImages = nextImages;
	}

	static syncRecursive(content, modeChanged) {
		const nextGroups = {};
		const nextImages = {};
		const sections = [];

		for (const [groupId, group] of Object.entries(content.groups || {})) {
			const previousGroup = gGroups[groupId];
			let section;
			let grid;
			if (previousGroup && !modeChanged) {
				section = previousGroup.section;
				grid = previousGroup.grid;
				const oldBar = section.querySelector(".folder-bar");
				const bar = DOMManager.htmlToDOM(group.barHtml);
				if (oldBar) { oldBar.replaceWith(bar); }
				else { section.prepend(bar); }
			} else {
				if (previousGroup) { previousGroup.section.remove(); }
				section = document.createElement("div");
				section.className = "folder-group";
				section.dataset.id = groupId;
				const bar = DOMManager.htmlToDOM(group.barHtml);
				grid = document.createElement("div");
				grid.className = "group-grid";
				section.append(bar, grid);
			}

			const bar = section.querySelector(".folder-bar");
			if (!bar) { continue; }
			const collapsed = gCollapsedGroups.has(groupId);
			section.classList.toggle("collapsed", collapsed);
			DOMManager.setBarCollapsed(bar, collapsed);

			const imageCount = Object.keys(group.images || {}).length;
			const countElement = bar.querySelector(".folder-bar-count");
			if (countElement) {
				countElement.textContent = `${imageCount} image${imageCount === 1 ? "" : "s"}`;
			}

			const imageElements = [];
			for (const [imageId, image] of Object.entries(group.images || {})) {
				const previousImage = gImages[imageId];
				let element;
				if (previousImage && !modeChanged && image.status !== "refresh") {
					element = previousImage.element;
				} else {
					if (previousImage) { previousImage.element.remove(); }
					element = DOMManager.htmlToDOM(image.html);
					if (previousImage) {
						const imageDom = element.querySelector("img[data-src]");
						if (imageDom) {
							const separator = imageDom.dataset.src.includes("?") ? "&" : "?";
							imageDom.dataset.src += separator + "cache=" + Date.now();
						}
					}
					EventListener.observeImages(element);
				}
				nextImages[imageId] = { element };
				imageElements.push(element);
			}
			grid.replaceChildren(...imageElements);

			nextGroups[groupId] = { section, bar, grid };
			sections.push(section);
		}

		for (const [groupId, entry] of Object.entries(gGroups)) {
			if (!nextGroups[groupId]) { entry.section.remove(); }
		}
		for (const [imageId, entry] of Object.entries(gImages)) {
			if (!nextImages[imageId]) { entry.element.remove(); }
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

	static updateToolbar() {
		const pathElement = document.querySelector(".toolbar .current-path");
		pathElement.textContent = gRoot.name || gRoot.path || "";
		pathElement.title = gRoot.path || "";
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

	static updateSelectionUI() {
		for (const element of document.querySelectorAll(".gallery-item")) {
			element.classList.toggle("selected", gSelection.has(element.dataset.id));
		}

		const selectionInfo = document.querySelector(".toolbar .selection-info");
		const selectedCount = gSelection.size;
		const { folders: folderCount, images: imageCount } = DOMManager.getCounts();
		if (selectedCount > 0) {
			selectionInfo.textContent = `${selectedCount} selected`;
		} else {
			selectionInfo.textContent = [
				`${folderCount} folder${folderCount === 1 ? "" : "s"}`,
				`${imageCount} image${imageCount === 1 ? "" : "s"}`,
			].join(", ");
		}
		document.querySelector(".toolbar .delete-button").disabled = selectedCount === 0;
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

		document.querySelector(".toolbar .up-button").addEventListener(
			"click", EventListener.navigateUp
		);
		document.querySelector(".toolbar .refresh-button").addEventListener(
			"click", () => vscode.postMessage({ command: "POST.gallery.refresh" })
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
		window.addEventListener("blur", () => {
			if (gMarquee) { EventListener.onMarqueeUp(); }
		});

		EventListener.observeImages(content);
	}

	static observeImages(root) {
		const images = root.matches && root.matches("img[data-src].unloaded")
			? [root]
			: root.querySelectorAll("img[data-src].unloaded");
		for (const image of images) {
			imageObserver.observe(image);
		}
	}

	/* ------------------------------ selection ------------------------------ */

	static getVisibleItems() {
		return [...document.querySelectorAll(".gallery-content .gallery-item")]
			.filter(element => element.getClientRects().length > 0);
	}

	static getItemOrder() {
		return EventListener.getVisibleItems().map(element => element.dataset.id);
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
				gSelection.clear();
				gAnchorId = null;
				DOMManager.updateSelectionUI();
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
				if (!additive) { gSelection.clear(); }
				const start = Math.min(anchorIndex, targetIndex);
				const end = Math.max(anchorIndex, targetIndex);
				for (let index = start; index <= end; index++) {
					gSelection.add(order[index]);
				}
				DOMManager.updateSelectionUI();
				return;
			}
		}

		if (additive) {
			if (gSelection.has(itemId)) { gSelection.delete(itemId); }
			else { gSelection.add(itemId); }
			gAnchorId = itemId;
		} else {
			gSelection.clear();
			gSelection.add(itemId);
			gAnchorId = itemId;
		}
		DOMManager.updateSelectionUI();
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
	}

	static setAllGroupsCollapsed(collapsed) {
		for (const [groupId, entry] of Object.entries(gGroups)) {
			if (collapsed) { gCollapsedGroups.add(groupId); }
			else { gCollapsedGroups.delete(groupId); }
			entry.section.classList.toggle("collapsed", collapsed);
			DOMManager.setBarCollapsed(entry.bar, collapsed);
		}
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
			gSelection.clear();
			gAnchorId = null;
			DOMManager.updateSelectionUI();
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

	static updateMarquee() {
		if (!gMarquee) { return; }
		const x1 = Math.min(gMarquee.startX, gMarquee.lastX);
		const x2 = Math.max(gMarquee.startX, gMarquee.lastX);
		const y1 = Math.min(gMarquee.startY, gMarquee.lastY);
		const y2 = Math.max(gMarquee.startY, gMarquee.lastY);

		const element = gMarquee.element;
		element.style.left = `${x1}px`;
		element.style.top = `${y1}px`;
		element.style.width = `${x2 - x1}px`;
		element.style.height = `${y2 - y1}px`;

		const selection = new Set(gMarquee.initial);
		for (const item of document.querySelectorAll(".gallery-item")) {
			if (item.getClientRects().length === 0) { continue; }
			const rect = item.getBoundingClientRect();
			if (rect.right >= x1 && rect.left <= x2
				&& rect.bottom >= y1 && rect.top <= y2) {
				selection.add(item.dataset.id);
			}
		}
		gSelection = selection;
		DOMManager.updateSelectionUI();
	}

	static onMarqueeUp() {
		if (!gMarquee) { return; }
		gMarquee.element.remove();
		clearInterval(gMarquee.scrollTimer);
		window.removeEventListener("mousemove", EventListener.onMarqueeMove);
		if (!gMarquee.moved) {
			if (!gMarquee.additive) {
				gSelection.clear();
				gAnchorId = null;
			}
		} else {
			gAnchorId = null;
			gSuppressClickUntil = Date.now() + 250;
		}
		gMarquee = null;
		DOMManager.updateSelectionUI();
	}

	static selectAll() {
		gSelection = new Set(EventListener.getItemOrder());
		gAnchorId = null;
		DOMManager.updateSelectionUI();
	}

	/* ------------------------------ drag & drop ------------------------------ */

	static onDragStart(event) {
		const item = event.target.closest(".gallery-item");
		if (!item) {
			event.preventDefault();
			return;
		}
		if (!gSelection.has(item.dataset.id)) {
			gSelection.clear();
			gSelection.add(item.dataset.id);
			gAnchorId = item.dataset.id;
			DOMManager.updateSelectionUI();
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
		if (!image || !text || !image.dataset.meta) { return; }
		text.textContent = EventListener.formatMetadata(image.dataset.meta, image);
	}

	static onContentMouseOut(event) {
		const tooltip = event.target.closest(".tooltip");
		if (!tooltip) { return; }
		if (event.relatedTarget && tooltip.contains(event.relatedTarget)) { return; }
		const text = tooltip.querySelector(".tooltip-text");
		if (text) { text.textContent = ""; }
	}

	static formatMetadata(metadata, image) {
		const data = JSON.parse(metadata);

		let sizeString;
		if (!data.size || data.size <= 0) {
			sizeString = "0 bytes";
		} else {
			const power = Math.floor(Math.log(data.size) / Math.log(1024));
			const unit = ["bytes", "kB", "MB", "GB", "TB", "PB"][power] || "bytes";
			sizeString = (data.size / Math.pow(1024, power)).toFixed(2) + " " + unit;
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

		return [
			`Dimensions: ${image.naturalWidth} x ${image.naturalHeight}`,
			`Type: ${data.ext}`,
			`Size: ${sizeString}`,
			`Modified: ${modified}`,
			`Created: ${created}`,
		].join("\n");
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
		vscode.postMessage({
			command: "POST.gallery.setViewMode",
			viewMode,
		});
	}

	static navigateUp() {
		if (!gRoot.canGoUp) { return; }
		vscode.postMessage({ command: "POST.gallery.navigateUp" });
	}

	static navigate(folderId) {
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
		vscode.postMessage({
			command: "POST.gallery.deleteItems",
			ids: [...gSelection],
		});
	}

	static onKeyDown(event) {
		const target = event.target;
		if (target && target.closest
			&& target.closest("button, a, input, select, textarea, [contenteditable='true']")) {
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
			gSelection.clear();
			gAnchorId = null;
			DOMManager.updateSelectionUI();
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
