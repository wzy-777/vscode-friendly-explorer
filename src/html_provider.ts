import * as vscode from 'vscode';
import * as utils from './utils';
import { TImage, TImageGroup, TSortValue, TSubfolder, TViewMode } from 'custom_typings';

const LIST_COLUMNS: Array<{ value: TSortValue, label: string }> = [
	{ value: "name", label: "Name" },
	{ value: "size", label: "Size" },
	{ value: "ext", label: "Type" },
	{ value: "mtime", label: "Date modified" },
	{ value: "ctime", label: "Date created" },
];

function formatSize(size: number) {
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

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
});

function formatDate(ms: number) {
	if (!ms) { return ""; }
	return DATE_FORMATTER.format(new Date(ms));
}

export default class HTMLProvider {
	placeholderUri: vscode.Uri;
	icons: Record<string, vscode.Uri>;
	jsFileUri: vscode.Uri;
	cssFileUri: vscode.Uri;

	constructor(private readonly context: vscode.ExtensionContext, private webview: vscode.Webview) {
		this.webview = webview;

		const asWebviewUri = (...args: string[]) => webview.asWebviewUri(
			vscode.Uri.joinPath(this.context.extensionUri, ...args)
		);
		this.placeholderUri = asWebviewUri("assets", "placeholder.jpg");
		this.icons = {
			"arrowUp": asWebviewUri("assets", "arrow-up.svg"),
			"arrowDown": asWebviewUri("assets", "arrow-down.svg"),
			"refresh": asWebviewUri("assets", "refresh.svg"),
			"trash": asWebviewUri("assets", "trash.svg"),
			"folder": asWebviewUri("assets", "folder.svg"),
			"grid": asWebviewUri("assets", "grid.svg"),
			"list": asWebviewUri("assets", "list.svg"),
			"tree": asWebviewUri("assets", "tree.svg"),
			"expandAll": asWebviewUri("assets", "expand-all.svg"),
			"collapseAll": asWebviewUri("assets", "collapse-all.svg"),
			"chevronRight": asWebviewUri("assets", "chevron-right.svg"),
			"chevronDown": asWebviewUri("assets", "chevron-down.svg"),
		};
		this.jsFileUri = asWebviewUri("src", "gallery", "script.js");
		this.cssFileUri = asWebviewUri("src", "gallery", "style.css");
	}

	fullHTML() {
		return `
		<!DOCTYPE html>
		<html lang="en">
		<head>${this.headHTML()}</head>
		<body>${this.bodyHTML()}</body>
		</html>
		`.trim();
	}

	headHTML() {
		const securityPolicyContent = [
			`default-src 'none';`,
			`script-src 'nonce-${utils.nonce}';`,
			`font-src ${this.webview.cspSource};`,
			`img-src ${this.webview.cspSource} https:;`,
			`style-src ${this.webview.cspSource};`,
		].join(' ');
		return `
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<meta http-equiv="Content-Security-Policy" content="${securityPolicyContent}">
		<link href="${this.cssFileUri}" rel="stylesheet" />
		<script defer nonce="${utils.nonce}" src="${this.jsFileUri}"></script>
		`.trim();
	}

	bodyHTML() {
		return [
			this.toolbarHTML(),
			this.listHeaderHTML(),
			`<div class="gallery-content grid-view"><p class="empty">Loading…</p></div>`,
		].join('\n').trim();
	}

	toolbarHTML() {
		const icon = (name: string) => utils.escapeHtml(this.icons[name].toString());
		return `
		<div class="toolbar">
			<button class="toolbar-button codicon up-button" title="Go to parent folder (Backspace)">
				<img src="${icon("arrowUp")}" alt="Go to parent folder" />
			</button>
			<button class="toolbar-button codicon refresh-button" title="Refresh">
				<img src="${icon("refresh")}" alt="Refresh" />
			</button>
			<button class="toolbar-button codicon expand-all" title="Expand all folders" hidden>
				<img src="${icon("expandAll")}" alt="Expand all folders" />
			</button>
			<button class="toolbar-button codicon collapse-all" title="Collapse all folders" hidden>
				<img src="${icon("collapseAll")}" alt="Collapse all folders" />
			</button>
			<div class="current-path"></div>
			<div class="toolbar-spacer"></div>
			<span class="loading-status" hidden><span class="loading-spinner"></span>Loading…</span>
			<div class="selection-info"></div>
			<button class="toolbar-button codicon delete-button" title="Delete selected items (Delete)" disabled>
				<img src="${icon("trash")}" alt="Delete selected items" />
			</button>
			<div class="view-toggle">
				<button class="toolbar-button codicon view-grid active" title="Grid view (current folder)">
					<img src="${icon("grid")}" alt="Grid view" />
				</button>
				<button class="toolbar-button codicon view-list" title="List view (current folder)">
					<img src="${icon("list")}" alt="List view" />
				</button>
				<button class="toolbar-button codicon view-recursive" title="Recursive view (all folders, expandable)">
					<img src="${icon("tree")}" alt="Recursive view" />
				</button>
			</div>
			<div class="sort-options">
				<span>Sort by</span>
				<select id="dropdown-sort" class="dropdown">
					<option value="name">Name</option>
					<option value="ext">File type</option>
					<option value="size">File size</option>
					<option value="ctime">Created date</option>
					<option value="mtime">Modified date</option>
				</select>
				<div class="sort-order">
					<button class="sort-order-arrow codicon" title="Toggle sort order">
						<img
							class="sort-order-arrow-img"
							src="${icon("arrowUp")}"
							data-arrow-up="${icon("arrowUp")}"
							data-arrow-down="${icon("arrowDown")}"
							alt="Sort order"
						/>
					</button>
				</div>
			</div>
		</div>
		`.trim();
	}

	listHeaderHTML() {
		const columns = LIST_COLUMNS.map(column => `
			<span class="list-col col-${column.value} sortable" data-sort="${column.value}">
				${column.label}<span class="sort-indicator"></span>
			</span>
		`).join("");
		return `
		<div class="list-header" hidden>
			<span class="list-col col-thumb"></span>${columns}
		</div>
		`.trim();
	}

	private itemAttributes(kind: "folder" | "image", id: string, name: string, className: string) {
		return [
			`class="${className}"`,
			`data-id="${utils.escapeHtml(id)}"`,
			`data-kind="${kind}"`,
			`data-name="${utils.escapeHtml(name)}"`,
			`draggable="true"`,
			kind === "folder" ? `title="${utils.escapeHtml(name)}"` : "",
		].filter(Boolean).join(" ");
	}

	folderItemHTML(folder: TSubfolder, viewMode: TViewMode) {
		const iconSrc = utils.escapeHtml(this.icons["folder"].toString());
		const name = utils.escapeHtml(folder.name);
		if (viewMode === "list") {
			const attributes = this.itemAttributes("folder", folder.id, folder.name, "gallery-item folder-item list-row");
			return `
			<div ${attributes}>
				<span class="list-col col-thumb"><img class="folder-icon" src="${iconSrc}" alt="" draggable="false" /></span>
				<span class="list-col col-name">${name}</span>
				<span class="list-col col-size">—</span>
				<span class="list-col col-type">Folder</span>
				<span class="list-col col-mtime">${utils.escapeHtml(folder.statsLoaded ? formatDate(folder.mtime) : "—")}</span>
				<span class="list-col col-ctime">${utils.escapeHtml(folder.statsLoaded ? formatDate(folder.ctime) : "—")}</span>
			</div>
			`.trim();
		}
		const attributes = this.itemAttributes("folder", folder.id, folder.name, "gallery-item folder-item");
		return `
		<div ${attributes}>
			<img class="folder-icon" src="${iconSrc}" alt="" draggable="false" />
			<div class="item-name">${name}</div>
		</div>
		`.trim();
	}

	/** Collapsible folder header used by the recursive view. */
	folderBarHTML(group: TImageGroup, label: string) {
		const chevronDown = utils.escapeHtml(this.icons["chevronDown"].toString());
		const chevronRight = utils.escapeHtml(this.icons["chevronRight"].toString());
		const count = group.images.length;
		return `
		<button
			class="folder-bar folder-item"
			data-id="${utils.escapeHtml(group.id)}"
			data-kind="folder"
			data-path="${utils.escapeHtml(group.path)}"
			data-state="expanded"
			title="${utils.escapeHtml(group.path)}"
		>
			<img
				class="folder-arrow"
				src="${chevronDown}"
				data-chevron-down="${chevronDown}"
				data-chevron-right="${chevronRight}"
				alt=""
			/>
			<span class="folder-bar-title">${utils.escapeHtml(label)}</span>
			<span class="folder-bar-count">${count} image${count === 1 ? "" : "s"}</span>
		</button>
		`.trim();
	}

	private imageUrl(image: TImage) {
		const base = this.webview.asWebviewUri(image.uri).toString();
		if (!image.mtime) { return base; }
		const separator = base.includes('?') ? '&' : '?';
		return `${base}${separator}t=${image.mtime}`;
	}

	imageItemHTML(image: TImage, viewMode: TViewMode) {
		const name = utils.escapeHtml(image.name);
		const src = utils.escapeHtml(this.imageUrl(image));
		const placeholder = utils.escapeHtml(this.placeholderUri.toString());
		const metadata = utils.escapeHtml(JSON.stringify({
			ext: image.ext,
			size: image.size,
			mtime: image.mtime,
			ctime: image.ctime,
		}));
		const sizeText = image.statsLoaded ? formatSize(image.size) : "—";
		const mtimeText = image.statsLoaded ? formatDate(image.mtime) : "—";
		const ctimeText = image.statsLoaded ? formatDate(image.ctime) : "—";
		if (viewMode === "list") {
			const attributes = this.itemAttributes("image", image.id, image.name, "gallery-item image-item list-row");
			return `
			<div ${attributes}>
				<span class="list-col col-thumb">
					<img class="list-thumb unloaded" src="${placeholder}" data-src="${src}" decoding="async" alt="" draggable="false" />
				</span>
				<span class="list-col col-name">${name}</span>
				<span class="list-col col-size">${utils.escapeHtml(sizeText)}</span>
				<span class="list-col col-type">${utils.escapeHtml(image.ext)}</span>
				<span class="list-col col-mtime">${utils.escapeHtml(mtimeText)}</span>
				<span class="list-col col-ctime">${utils.escapeHtml(ctimeText)}</span>
			</div>
			`.trim();
		}

		const attributes = this.itemAttributes("image", image.id, image.name, "gallery-item image-item image-container tooltip");
		return `
		<div ${attributes}>
			<span class="tooltip-text"></span>
			<img
				class="image unloaded"
				src="${placeholder}"
				data-src="${src}"
				data-meta='${metadata}'
				decoding="async"
				alt="${name}"
				draggable="false"
			/>
			<div class="filename">${name}</div>
		</div>
		`.trim();
	}
}
