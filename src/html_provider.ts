import * as vscode from 'vscode';
import * as utils from './utils';
import { t, htmlLang, intlLocale, getWebviewMessages, MessageKey } from './i18n';
import { canGenerateThumbnail } from './gallery/thumbnails';
import { TImage, TImageGroup, TSortValue, TSubfolder, TViewMode } from 'custom_typings';

const LIST_COLUMNS: Array<{ value: TSortValue, labelKey: MessageKey }> = [
	{ value: "name", labelKey: "html.column.name" },
	{ value: "size", labelKey: "html.column.size" },
	{ value: "ext", labelKey: "html.column.ext" },
	{ value: "mtime", labelKey: "html.column.mtime" },
	{ value: "ctime", labelKey: "html.column.ctime" },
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

let dateFormatter: Intl.DateTimeFormat | undefined;

function formatDate(ms: number) {
	if (!ms) { return ""; }
	// Resolve lazily: this module is loaded before activate() runs initI18n(),
	// so a module-scope formatter would freeze the default locale.
	if (!dateFormatter) {
		dateFormatter = new Intl.DateTimeFormat(intlLocale(), {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		});
	}
	return dateFormatter.format(new Date(ms));
}

/** Map a file extension (lower case) to one of the bundled file-type icons. */
const FILE_ICON_EXTENSIONS: Record<string, string> = {};
function registerFileIcon(icon: string, extensions: string[]) {
	for (const extension of extensions) { FILE_ICON_EXTENSIONS[extension] = icon; }
}
registerFileIcon("filePdf", ["pdf"]);
registerFileIcon("fileZip", [
	"zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst", "lz", "lzma", "iso", "dmg",
]);
registerFileIcon("fileCode", [
	"js", "jsx", "mjs", "cjs", "ts", "tsx", "json", "jsonc", "vue", "svelte",
	"py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "c", "h", "cc", "cpp", "cxx",
	"hpp", "cs", "php", "swift", "m", "mm", "scala", "lua", "pl", "pm", "r", "jl",
	"sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql",
	"html", "htm", "css", "scss", "sass", "less", "yml", "yaml", "toml", "ini", "cfg",
	"conf", "xml", "gradle", "lock", "gitignore", "gitattributes", "editorconfig",
]);
registerFileIcon("fileMedia", [
	"mp3", "wav", "flac", "ogg", "oga", "m4a", "aac", "opus", "wma", "aiff", "aif",
	"mp4", "mkv", "avi", "mov", "webm", "wmv", "flv", "m4v", "mpg", "mpeg", "3gp",
]);
registerFileIcon("fileBinary", [
	"exe", "dll", "so", "dylib", "bin", "o", "obj", "a", "lib", "class",
	"jar", "war", "pyc", "pyo", "wasm", "dat", "db", "sqlite", "sqlite3",
	"ttf", "otf", "woff", "woff2", "eot",
]);
registerFileIcon("fileText", [
	"txt", "text", "log", "md", "markdown", "rst", "tex", "csv", "tsv", "rtf",
	"doc", "docx", "odt", "xls", "xlsx", "ods", "ppt", "pptx", "odp",
]);
const FILE_ICON_NAMES: Record<string, string> = {
	"dockerfile": "fileCode",
	"makefile": "fileCode",
	"gitignore": "fileCode",
	"gitattributes": "fileCode",
	"gitmodules": "fileCode",
	"editorconfig": "fileCode",
	"env": "fileCode",
	"license": "fileText",
	"readme": "fileText",
	"changelog": "fileText",
};

function fileIconKey(name: string, ext: string) {
	const base = name.toLowerCase().replace(/^\./, "");
	if (base === "cmakelists.txt") { return "fileCode"; }
	if (FILE_ICON_NAMES[base]) { return FILE_ICON_NAMES[base]; }
	return FILE_ICON_EXTENSIONS[ext.toLowerCase()] ?? "file";
}

export default class HTMLProvider {
	placeholderUri: vscode.Uri;
	icons: Record<string, vscode.Uri>;
	jsFileUri: vscode.Uri;
	cssFileUri: vscode.Uri;
	/** Set by the gallery when generated thumbnails are available this session. */
	thumbnailsEnabled = false;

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
			"regenerateThumbnails": asWebviewUri("assets", "regenerate-thumbnails.svg"),
			"expandAll": asWebviewUri("assets", "expand-all.svg"),
			"collapseAll": asWebviewUri("assets", "collapse-all.svg"),
			"chevronRight": asWebviewUri("assets", "chevron-right.svg"),
			"chevronDown": asWebviewUri("assets", "chevron-down.svg"),
			"file": asWebviewUri("assets", "file.svg"),
			"fileCode": asWebviewUri("assets", "file-code.svg"),
			"filePdf": asWebviewUri("assets", "file-pdf.svg"),
			"fileZip": asWebviewUri("assets", "file-zip.svg"),
			"fileMedia": asWebviewUri("assets", "file-media.svg"),
			"fileBinary": asWebviewUri("assets", "file-binary.svg"),
			"fileText": asWebviewUri("assets", "file-text.svg"),
		};
		this.jsFileUri = asWebviewUri("src", "gallery", "script.js");
		this.cssFileUri = asWebviewUri("src", "gallery", "style.css");
	}

	fullHTML() {
		return `
		<!DOCTYPE html>
		<html lang="${htmlLang()}">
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
		// The webview cannot import src/i18n.ts, so hand it the active table.
		// Escaping "<" keeps the JSON from closing the inline script early.
		const messages = JSON.stringify(getWebviewMessages()).replace(/</g, '\\u003c');
		return `
		<meta charset="UTF-8">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		<meta http-equiv="Content-Security-Policy" content="${securityPolicyContent}">
		<script nonce="${utils.nonce}">
			window.__FEXP_I18N__ = ${messages};
			window.__FEXP_LOCALE__ = "${intlLocale()}";
		</script>
		<link href="${this.cssFileUri}" rel="stylesheet" />
		<script defer nonce="${utils.nonce}" src="${this.jsFileUri}"></script>
		`.trim();
	}

	bodyHTML() {
		return [
			this.toolbarHTML(),
			this.listHeaderHTML(),
			`<div class="gallery-content grid-view"><p class="empty">${utils.escapeHtml(t('html.empty.loading'))}</p></div>`,
		].join('\n').trim();
	}

	toolbarHTML() {
		const icon = (name: string) => utils.escapeHtml(this.icons[name].toString());
		const label = (key: MessageKey, ...args: Array<string | number>) =>
			utils.escapeHtml(t(key, ...args));
		return `
		<div class="toolbar">
			<button class="toolbar-button codicon up-button" title="${label('html.toolbar.goUp')}">
				<img src="${icon("arrowUp")}" alt="${label('html.toolbar.goUpAlt')}" />
			</button>
			<button class="toolbar-button codicon refresh-button" title="${label('html.toolbar.refresh')}">
				<img src="${icon("refresh")}" alt="${label('html.toolbar.refreshAlt')}" />
			</button>
			<button class="toolbar-button codicon toolbar-labelled expand-all" title="${label('html.toolbar.expandAll')}" hidden>
				<img src="${icon("expandAll")}" alt="" />
				<span class="toolbar-button-label">${label('html.toolbar.expandAllLabel')}</span>
			</button>
			<button class="toolbar-button codicon toolbar-labelled collapse-all" title="${label('html.toolbar.collapseAll')}" hidden>
				<img src="${icon("collapseAll")}" alt="" />
				<span class="toolbar-button-label">${label('html.toolbar.collapseAllLabel')}</span>
			</button>
			<div
				class="current-path"
				tabindex="0"
				role="textbox"
				aria-label="${label('html.toolbar.pathAria')}"
				title="${label('html.toolbar.pathTitle')}"
			></div>
			<div class="toolbar-spacer"></div>
			<span class="loading-status" hidden><span class="loading-spinner"></span>${label('html.toolbar.loading')}</span>
			<div class="search-box">
				<input
					class="search-input"
					type="search"
					placeholder="${label('html.toolbar.searchPlaceholder')}"
					spellcheck="false"
					aria-label="${label('html.toolbar.searchAria')}"
				/>
				<span class="search-count" hidden></span>
			</div>
			<div class="selection-info"></div>
			<button class="toolbar-button codicon delete-button" title="${label('html.toolbar.deleteTitle')}" disabled>
				<img src="${icon("trash")}" alt="${label('html.toolbar.deleteAlt')}" />
			</button>
			<div class="view-toggle">
				<button class="toolbar-button codicon view-grid active" title="${label('html.toolbar.viewGridTitle')}">
					<img src="${icon("grid")}" alt="${label('html.toolbar.viewGridAlt')}" />
				</button>
				<button class="toolbar-button codicon view-list" title="${label('html.toolbar.viewListTitle')}">
					<img src="${icon("list")}" alt="${label('html.toolbar.viewListAlt')}" />
				</button>
				<button class="toolbar-button codicon view-recursive" title="${label('html.toolbar.viewRecursiveTitle')}">
					<img src="${icon("tree")}" alt="${label('html.toolbar.viewRecursiveAlt')}" />
				</button>
			</div>
			<button class="toolbar-button codicon regenerate-thumbnails-button" title="${label('html.toolbar.regenerateThumbnailsTitle')}" hidden>
				<img src="${icon("regenerateThumbnails")}" alt="${label('html.toolbar.regenerateThumbnailsAlt')}" />
			</button>
			<div class="sort-options">
				<span>${label('html.toolbar.sortBy')}</span>
				<select id="dropdown-sort" class="dropdown">
					<option value="name">${label('html.sort.name')}</option>
					<option value="ext">${label('html.sort.ext')}</option>
					<option value="size">${label('html.sort.size')}</option>
					<option value="ctime">${label('html.sort.ctime')}</option>
					<option value="mtime">${label('html.sort.mtime')}</option>
				</select>
				<div class="sort-order">
					<button class="sort-order-arrow codicon" title="${label('html.sort.orderTitle')}">
						<img
							class="sort-order-arrow-img"
							src="${icon("arrowUp")}"
							data-arrow-up="${icon("arrowUp")}"
							data-arrow-down="${icon("arrowDown")}"
							alt="${label('html.sort.orderAlt')}"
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
				${utils.escapeHtml(t(column.labelKey))}<span class="sort-indicator"></span>
			</span>
		`).join("");
		return `
		<div class="list-header" hidden>
			<span class="list-col col-thumb"></span>${columns}
		</div>
		`.trim();
	}

	private itemAttributes(
		kind: "folder" | "image" | "file",
		id: string,
		name: string,
		className: string,
		title?: string,
	) {
		return [
			`class="${className}"`,
			`data-id="${utils.escapeHtml(id)}"`,
			`data-kind="${kind}"`,
			`data-name="${utils.escapeHtml(name)}"`,
			`draggable="true"`,
			title ? `title="${utils.escapeHtml(title)}"` : "",
		].filter(Boolean).join(" ");
	}

	private fileIconUri(file: TImage) {
		return this.icons[fileIconKey(file.name, file.ext)].toString();
	}

	folderItemHTML(folder: TSubfolder, viewMode: TViewMode) {
		const iconSrc = utils.escapeHtml(this.icons["folder"].toString());
		const name = utils.escapeHtml(folder.name);
		if (viewMode === "list") {
			const attributes = this.itemAttributes(
				"folder", folder.id, folder.name, "gallery-item folder-item list-row", folder.name,
			);
			return `
			<div ${attributes}>
				<span class="list-col col-thumb"><img class="folder-icon" src="${iconSrc}" alt="" draggable="false" /></span>
				<span class="list-col col-name">${name}</span>
				<span class="list-col col-size">—</span>
				<span class="list-col col-type">${utils.escapeHtml(t('html.list.folderType'))}</span>
				<span class="list-col col-mtime">${utils.escapeHtml(folder.statsLoaded ? formatDate(folder.mtime) : "—")}</span>
				<span class="list-col col-ctime">${utils.escapeHtml(folder.statsLoaded ? formatDate(folder.ctime) : "—")}</span>
			</div>
			`.trim();
		}
		// Folders have no size, but the hover card shows the full name (grid
		// names are clamped), the absolute location and the streamed timestamps.
		const metadata = utils.escapeHtml(JSON.stringify({
			path: utils.getDisplayPath(folder.uri),
			mtime: folder.mtime,
			ctime: folder.ctime,
		}));
		const attributes = this.itemAttributes(
			"folder", folder.id, folder.name, "gallery-item folder-item tooltip",
		);
		return `
		<div ${attributes} data-meta='${metadata}'>
			<span class="tooltip-text"></span>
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
		const countLabel = utils.escapeHtml(t(
			count === 1 ? 'html.folderBar.fileCountOne' : 'html.folderBar.fileCountOther',
			count,
		));
		const metadata = utils.escapeHtml(JSON.stringify({
			path: utils.getDisplayPath(group.uri),
			mtime: group.mtime,
			ctime: group.ctime,
		}));
		return `
		<button
			class="folder-bar folder-item tooltip"
			data-id="${utils.escapeHtml(group.id)}"
			data-kind="folder"
			data-name="${utils.escapeHtml(label)}"
			data-path="${utils.escapeHtml(group.path)}"
			data-meta='${metadata}'
			data-state="expanded"${count === 0 ? ' data-empty="1"' : ''}
		>
			<img
				class="folder-arrow"
				src="${chevronDown}"
				data-chevron-down="${chevronDown}"
				data-chevron-right="${chevronRight}"
				alt=""
			/>
			<span class="folder-bar-title">${utils.escapeHtml(label)}</span>
			<span class="folder-bar-count">${countLabel}</span>
			<span class="tooltip-text"></span>
		</button>
		`.trim();
	}

	private imageUrl(image: TImage) {
		const base = this.webview.asWebviewUri(image.uri).toString();
		if (!image.mtime) { return base; }
		const separator = base.includes('?') ? '&' : '?';
		return `${base}${separator}t=${image.mtime}`;
	}

	imageItemHTML(file: TImage, viewMode: TViewMode) {
		const name = utils.escapeHtml(file.name);
		const kind = file.isImage ? "image" : "file";
		const src = file.isImage ? utils.escapeHtml(this.imageUrl(file)) : "";
		const placeholder = utils.escapeHtml(this.placeholderUri.toString());
		const fileIcon = file.isImage ? "" : utils.escapeHtml(this.fileIconUri(file));
		// When thumbnails are available, eligible images start with no data-src:
		// the original must not start downloading until a thumbnail (or the
		// explicit fallback) arrives. data-original keeps the original URL.
		const useThumbnail = file.isImage
			&& this.thumbnailsEnabled
			&& canGenerateThumbnail(file);
		const sourceAttributes = useThumbnail
			? `data-original="${src}" data-thumb="1"`
			: `data-src="${src}"`;
		const metadata = utils.escapeHtml(JSON.stringify({
			ext: file.ext,
			size: file.size,
			mtime: file.mtime,
			ctime: file.ctime,
		}));
		const sizeText = file.statsLoaded ? formatSize(file.size) : "—";
		const mtimeText = file.statsLoaded ? formatDate(file.mtime) : "—";
		const ctimeText = file.statsLoaded ? formatDate(file.ctime) : "—";
		if (viewMode === "list") {
			const attributes = this.itemAttributes(
				kind,
				file.id,
				file.name,
				`gallery-item ${file.isImage ? "image-item" : "file-item"} list-row`,
			);
			const thumbnail = file.isImage
				? `<img class="list-thumb unloaded" src="${placeholder}" ${sourceAttributes} decoding="async" alt="" draggable="false" />`
				: `<img class="list-file-icon" src="${fileIcon}" alt="" draggable="false" />`;
			return `
			<div ${attributes}>
				<span class="list-col col-thumb">${thumbnail}</span>
				<span class="list-col col-name">${name}</span>
				<span class="list-col col-size">${utils.escapeHtml(sizeText)}</span>
				<span class="list-col col-type">${utils.escapeHtml(file.ext)}</span>
				<span class="list-col col-mtime">${utils.escapeHtml(mtimeText)}</span>
				<span class="list-col col-ctime">${utils.escapeHtml(ctimeText)}</span>
			</div>
			`.trim();
		}

		const attributes = this.itemAttributes(
			kind,
			file.id,
			file.name,
			`gallery-item ${file.isImage ? "image-item" : "file-item file-card"} image-container tooltip`,
		);
		const preview = file.isImage
			? `<img
					class="image unloaded"
					src="${placeholder}"
					${sourceAttributes}
					decoding="async"
					alt="${name}"
					draggable="false"
				/>`
			: `<img class="file-icon" src="${fileIcon}" alt="" draggable="false" />`;
		return `
		<div ${attributes} data-meta='${metadata}'>
			<span class="tooltip-text"></span>
			${preview}
			<div class="filename">${name}</div>
		</div>
		`.trim();
	}
}
