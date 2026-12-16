/* eslint-disable @typescript-eslint/naming-convention -- message keys are dotted by design */
import * as vscode from 'vscode';

/**
 * Lightweight localization for the extension host and the webviews.
 *
 * The language follows VS Code's display language (`vscode.env.language`), so
 * `package.nls.json` / `package.nls.zh-cn.json` and the runtime strings stay in
 * sync. Webviews do not inherit VS Code's l10n machinery, so the active message
 * table is injected into the gallery HTML (see HTMLProvider) and read by
 * `script.js` through `window.__FEXP_I18N__`.
 */

export type Locale = 'en' | 'zh-cn';

const en = {
	// ----- gallery / extension host -----
	'gallery.error.workingFolderNotFound': 'Friendly File Explorer: Working folder not found, open a folder and try again',
	'gallery.error.failedToOpen': 'Friendly File Explorer: Failed to open "{0}": {1}',
	'gallery.workspaceFolderPick.placeholder': 'Select a folder to open in Friendly File Explorer',
	'gallery.panel.title': 'Friendly File Explorer: {0}',
	'gallery.error.invalidFolderPath': 'Friendly File Explorer: Invalid folder path "{0}"',
	'gallery.error.folderNotFound': 'Friendly File Explorer: Folder not found "{0}"',
	'gallery.error.notAFolder': 'Friendly File Explorer: Not a folder "{0}"',
	'gallery.error.moveIntoSelf': 'Friendly File Explorer: A folder cannot be moved into itself.',
	'gallery.error.moveIntoSelfOrSubfolder': 'Friendly File Explorer: A folder cannot be moved into itself or one of its subfolders.',
	'gallery.info.alreadyInTarget.one': 'Friendly File Explorer: The selected item is already in "{0}".',
	'gallery.info.alreadyInTarget.other': 'Friendly File Explorer: The selected items are already in "{0}".',
	'gallery.quickPick.currentGalleryFolder': 'Current gallery folder',
	'gallery.quickPick.browseTitle': 'Move to Folder',
	'gallery.quickPick.selectThisFolder': '$(check) Use this folder',
	'gallery.quickPick.parentFolder': '$(arrow-up) Parent folder',
	'gallery.quickPick.shortcuts': 'Shortcuts',
	'gallery.quickPick.subfolders': 'Subfolders',
	'gallery.quickPick.noSubfolders': 'No subfolders',
	'gallery.quickPick.enterFolderPath': '$(edit) Enter a folder path…',
	'gallery.quickPick.enterFolderPathDescription': 'Absolute path, file:// URI, or path relative to the current folder',
	'gallery.quickPick.moveOne.placeholder': 'Move "{0}" to folder',
	'gallery.quickPick.moveMany.placeholder': 'Move {0} items to folder',
	'gallery.input.moveToFolder.prompt': 'Move to folder',
	'gallery.input.moveToFolder.placeholder': 'Absolute folder path on the file system',
	'gallery.input.moveToFolder.invalid': 'Enter a valid folder path',
	'gallery.error.moveConflict': 'Friendly File Explorer: Cannot move because these names already exist in "{0}": {1}',
	'gallery.error.failedToMove': 'Friendly File Explorer: Failed to move {0} item(s): {1}',
	'gallery.error.targetGone': 'Friendly File Explorer: The target folder is no longer available. Refresh and try again.',
	'gallery.error.pasteConflict': 'Friendly File Explorer: Cannot paste into "{0}". These names already exist or are invalid: {1}',
	'gallery.conflict.insideSource': '{0} (target is inside the source)',
	'gallery.conflict.duplicateName': '{0} (duplicate name)',
	'gallery.error.failedToPasteMove': 'Friendly File Explorer: Failed to move {0} item(s): {1}',
	'gallery.error.failedToPasteCopy': 'Friendly File Explorer: Failed to copy {0} item(s): {1}',
	'gallery.status.movedOne': 'Friendly File Explorer: Moved {0} item',
	'gallery.status.movedOther': 'Friendly File Explorer: Moved {0} items',
	'gallery.status.copiedOne': 'Friendly File Explorer: Copied {0} item',
	'gallery.status.copiedOther': 'Friendly File Explorer: Copied {0} items',
	'gallery.status.cutOne': 'Friendly File Explorer: Cut {0} item',
	'gallery.status.cutOther': 'Friendly File Explorer: Cut {0} items',
	'gallery.info.outsideWorkspace': "Friendly File Explorer: This item is outside the workspace, so VS Code's Explorer cannot reveal it.",
	'gallery.status.selectionGone': 'Friendly File Explorer: The selected item is no longer available',
	'gallery.status.copiedPath': 'Friendly File Explorer: Copied path',
	'gallery.status.copiedPaths': 'Friendly File Explorer: Copied {0} paths',
	'gallery.status.copiedRelativePath': 'Friendly File Explorer: Copied relative path',
	'gallery.status.copiedRelativePaths': 'Friendly File Explorer: Copied {0} relative paths',
	'gallery.error.targetGoneRefresh': 'Friendly File Explorer: The target folder is no longer available. Please refresh and try again.',
	'gallery.input.newFolderName': 'New folder name',
	'gallery.input.newFolderNameIn': 'New folder name in "{0}"',
	'gallery.suggest.newFolder': 'New Folder',
	'gallery.info.createdFolderRoot': 'Friendly File Explorer: Created folder "{0}". Empty folders are not shown in recursive view; switch to Grid or List to see it.',
	'gallery.info.createdFolderInRecursive': 'Friendly File Explorer: Created folder "{0}" in "{1}". Empty folders are not shown in recursive view; open that folder in Grid or List to see it.',
	'gallery.info.createdFolderIn': 'Friendly File Explorer: Created folder "{0}" in "{1}".',
	'gallery.error.nameExists': 'Friendly File Explorer: "{0}" already exists in this folder.',
	'gallery.thumbnails.cleared': 'Friendly File Explorer: Thumbnail cache cleared.',
	'gallery.error.itemGoneRefresh': 'Friendly File Explorer: The selected item is no longer available. Please refresh and try again.',
	'gallery.error.cannotRenameRoot': 'Friendly File Explorer: The folder open in Friendly File Explorer cannot be renamed from here.',
	'gallery.error.cannotDeleteRoot': 'Friendly File Explorer: The folder open in Friendly File Explorer cannot be deleted from here.',
	'gallery.input.renameFolder': 'Rename folder "{0}"',
	'gallery.input.renameFile': 'Rename file "{0}"',
	'gallery.error.failedToDelete': 'Friendly File Explorer: Failed to delete {0} item(s): {1}',
	'gallery.dialog.delete.titleTrashOne': 'Delete {0} item?',
	'gallery.dialog.delete.titleTrashOther': 'Delete {0} items?',
	'gallery.dialog.delete.titlePermanentOne': 'Permanently Delete {0} item?',
	'gallery.dialog.delete.titlePermanentOther': 'Permanently Delete {0} items?',
	'gallery.dialog.delete.trashDetail': 'Selected items will be moved to the system Trash / Recycle Bin.',
	'gallery.dialog.delete.permanentDetail': 'Selected items will be permanently deleted. This cannot be undone.',
	'gallery.dialog.delete.folderDetail': 'Folders are deleted recursively, including any non-image files.',
	'gallery.dialog.delete.buttonTrash': 'Delete',
	'gallery.dialog.delete.buttonPermanent': 'Permanently Delete',
	'gallery.dialog.delete.moreNames': '...and {0} more',
	'gallery.error.generic': 'Friendly File Explorer: {0}',
	'itemKind.folder': 'Folder',
	'itemKind.image': 'Image',
	'itemKind.file': 'File',

	// ----- utils -----
	'utils.error.workingFolderNotFound': 'Friendly File Explorer: Working folder not found, open a folder and try again',
	'utils.error.nameEmpty': 'Name must not be empty',
	'utils.error.nameInvalid': 'Invalid name',
	'utils.error.namePathSeparators': 'Name must not contain path separators',
	'utils.error.nameControlChars': 'Name must not contain control characters',
	'utils.error.nameWindowsChars': 'Name must not contain < > : " | ? *',
	'utils.error.nameTrailing': 'Name must not end with a space or dot',
	'utils.error.nameReserved': 'That name is reserved on Windows',

	// ----- HTML shell / toolbar -----
	'html.toolbar.goUp': 'Go to parent folder (Backspace)',
	'html.toolbar.goUpAlt': 'Go to parent folder',
	'html.toolbar.refresh': 'Refresh',
	'html.toolbar.refreshAlt': 'Refresh',
	'html.toolbar.expandAll': 'Expand all folders',
	'html.toolbar.expandAllLabel': 'Expand all',
	'html.toolbar.collapseAll': 'Collapse all folders',
	'html.toolbar.collapseAllLabel': 'Collapse all',
	'html.toolbar.pathAria': 'Current folder path',
	'html.toolbar.pathTitle': 'Current folder path — click to edit',
	'html.toolbar.loading': 'Loading…',
	'html.toolbar.searchPlaceholder': 'Search files (Ctrl+F)',
	'html.toolbar.searchAria': 'Search files',
	'html.toolbar.deleteTitle': 'Delete selected items (Delete)',
	'html.toolbar.deleteAlt': 'Delete selected items',
	'html.toolbar.viewGridTitle': 'Grid view (current folder)',
	'html.toolbar.viewGridAlt': 'Grid view',
	'html.toolbar.viewListTitle': 'List view (current folder)',
	'html.toolbar.viewListAlt': 'List view',
	'html.toolbar.viewRecursiveTitle': 'Recursive view (all files, expandable)',
	'html.toolbar.viewRecursiveAlt': 'Recursive view',
	'html.toolbar.sortBy': 'Sort by',
	'html.sort.name': 'Name',
	'html.sort.ext': 'File type',
	'html.sort.size': 'File size',
	'html.sort.ctime': 'Created date',
	'html.sort.mtime': 'Modified date',
	'html.sort.orderTitle': 'Toggle sort order',
	'html.sort.orderAlt': 'Sort order',
	'html.column.name': 'Name',
	'html.column.size': 'Size',
	'html.column.ext': 'Type',
	'html.column.mtime': 'Date modified',
	'html.column.ctime': 'Date created',
	'html.list.folderType': 'Folder',
	'html.folderBar.fileCountOne': '{0} file',
	'html.folderBar.fileCountOther': '{0} files',
	'html.empty.loading': 'Loading…',

	// ----- viewer -----
	'viewer.title': 'Friendly File Explorer: Viewer',

	// ----- webview runtime -----
	'webview.menu.cut': 'Cut',
	'webview.menu.copy': 'Copy',
	'webview.menu.paste': 'Paste',
	'webview.menu.moveToFolder': 'Move to Folder…',
	'webview.menu.rename': 'Rename',
	'webview.menu.delete': 'Delete',
	'webview.menu.copyPath': 'Copy Path',
	'webview.menu.copyRelativePath': 'Copy Relative Path',
	'webview.menu.reveal': 'Reveal in VS Code Explorer',
	'webview.menu.newFolder': 'New Folder',
	'webview.empty.missingFolder': 'This folder no longer exists. Use Up to open its parent, or Refresh to try again.',
	'webview.empty.noMatches': 'No matches for "{0}".',
	'webview.empty.noFiles': 'No files or subfolders found in this folder.',
	'webview.empty.noFilesTree': 'No files found in this folder tree.',
	'webview.status.selected': '{0} selected',
	'webview.status.folderOne': '{0} folder',
	'webview.status.folderOther': '{0} folders',
	'webview.status.fileOne': '{0} file',
	'webview.status.fileOther': '{0} files',
	'webview.status.matchOne': '{0} match',
	'webview.status.matchOther': '{0} matches',
	'webview.path.clickToEdit': 'Click to edit the folder path',
	'webview.meta.type': 'Type: {0}',
	'webview.meta.folder': 'Folder',
	'webview.meta.zeroBytes': '0 bytes',
	'webview.meta.dimensions': 'Dimensions: {0}',
	'webview.meta.location': 'Location: {0}',
	'webview.meta.size': 'Size: {0}',
	'webview.meta.modified': 'Modified: {0}',
	'webview.meta.created': 'Created: {0}',
	'webview.meta.contains': 'Contains {0}, {1}',
} as const;

export type MessageKey = keyof typeof en;

const zhCn: Record<MessageKey, string> = {
	// ----- gallery / extension host -----
	'gallery.error.workingFolderNotFound': 'Friendly File Explorer：找不到工作文件夹，请打开一个文件夹后重试',
	'gallery.error.failedToOpen': 'Friendly File Explorer：无法打开 "{0}"：{1}',
	'gallery.workspaceFolderPick.placeholder': '选择要在 Friendly File Explorer 中打开的文件夹',
	'gallery.panel.title': 'Friendly File Explorer：{0}',
	'gallery.error.invalidFolderPath': 'Friendly File Explorer：无效的文件夹路径 "{0}"',
	'gallery.error.folderNotFound': 'Friendly File Explorer：找不到文件夹 "{0}"',
	'gallery.error.notAFolder': 'Friendly File Explorer："{0}" 不是文件夹',
	'gallery.error.moveIntoSelf': 'Friendly File Explorer：无法将文件夹移动到它自身内部。',
	'gallery.error.moveIntoSelfOrSubfolder': 'Friendly File Explorer：无法将文件夹移动到它自身或其子文件夹内部。',
	'gallery.info.alreadyInTarget.one': 'Friendly File Explorer：所选项目已经在 "{0}" 中。',
	'gallery.info.alreadyInTarget.other': 'Friendly File Explorer：所选项目已经在 "{0}" 中。',
	'gallery.quickPick.currentGalleryFolder': '当前画廊文件夹',
	'gallery.quickPick.browseTitle': '移动到文件夹',
	'gallery.quickPick.selectThisFolder': '$(check) 使用此文件夹',
	'gallery.quickPick.parentFolder': '$(arrow-up) 上级文件夹',
	'gallery.quickPick.shortcuts': '快捷位置',
	'gallery.quickPick.subfolders': '子文件夹',
	'gallery.quickPick.noSubfolders': '没有子文件夹',
	'gallery.quickPick.enterFolderPath': '$(edit) 输入文件夹路径…',
	'gallery.quickPick.enterFolderPathDescription': '绝对路径、file:// URI，或相对于当前文件夹的路径',
	'gallery.quickPick.moveOne.placeholder': '将 "{0}" 移动到文件夹',
	'gallery.quickPick.moveMany.placeholder': '将 {0} 个项目移动到文件夹',
	'gallery.input.moveToFolder.prompt': '移动到文件夹',
	'gallery.input.moveToFolder.placeholder': '文件系统上的绝对文件夹路径',
	'gallery.input.moveToFolder.invalid': '请输入有效的文件夹路径',
	'gallery.error.moveConflict': 'Friendly File Explorer：无法移动，因为以下名称在 "{0}" 中已存在：{1}',
	'gallery.error.failedToMove': 'Friendly File Explorer：移动 {0} 个项目失败：{1}',
	'gallery.error.targetGone': 'Friendly File Explorer：目标文件夹已不可用。请刷新后重试。',
	'gallery.error.pasteConflict': 'Friendly File Explorer：无法粘贴到 "{0}"。以下名称已存在或无效：{1}',
	'gallery.conflict.insideSource': '{0}（目标位于源内部）',
	'gallery.conflict.duplicateName': '{0}（名称重复）',
	'gallery.error.failedToPasteMove': 'Friendly File Explorer：移动 {0} 个项目失败：{1}',
	'gallery.error.failedToPasteCopy': 'Friendly File Explorer：复制 {0} 个项目失败：{1}',
	'gallery.status.movedOne': 'Friendly File Explorer：已移动 {0} 个项目',
	'gallery.status.movedOther': 'Friendly File Explorer：已移动 {0} 个项目',
	'gallery.status.copiedOne': 'Friendly File Explorer：已复制 {0} 个项目',
	'gallery.status.copiedOther': 'Friendly File Explorer：已复制 {0} 个项目',
	'gallery.status.cutOne': 'Friendly File Explorer：已剪切 {0} 个项目',
	'gallery.status.cutOther': 'Friendly File Explorer：已剪切 {0} 个项目',
	'gallery.info.outsideWorkspace': 'Friendly File Explorer：该项目在工作区之外，VS Code 的资源管理器无法定位它。',
	'gallery.status.selectionGone': 'Friendly File Explorer：所选项目已不可用',
	'gallery.status.copiedPath': 'Friendly File Explorer：已复制路径',
	'gallery.status.copiedPaths': 'Friendly File Explorer：已复制 {0} 个路径',
	'gallery.status.copiedRelativePath': 'Friendly File Explorer：已复制相对路径',
	'gallery.status.copiedRelativePaths': 'Friendly File Explorer：已复制 {0} 个相对路径',
	'gallery.error.targetGoneRefresh': 'Friendly File Explorer：目标文件夹已不可用。请刷新后重试。',
	'gallery.input.newFolderName': '新建文件夹名称',
	'gallery.input.newFolderNameIn': '在 "{0}" 中新建文件夹名称',
	'gallery.suggest.newFolder': '新建文件夹',
	'gallery.info.createdFolderRoot': 'Friendly File Explorer：已创建文件夹 "{0}"。递归视图不会显示空文件夹；切换到网格或列表视图即可看到。',
	'gallery.info.createdFolderInRecursive': 'Friendly File Explorer：已在 "{1}" 中创建文件夹 "{0}"。递归视图不会显示空文件夹；请在网格或列表中打开该文件夹查看。',
	'gallery.info.createdFolderIn': 'Friendly File Explorer：已在 "{1}" 中创建文件夹 "{0}"。',
	'gallery.error.nameExists': 'Friendly File Explorer："{0}" 已在此文件夹中存在。',
	'gallery.thumbnails.cleared': 'Friendly File Explorer：缩略图缓存已清除。',
	'gallery.error.itemGoneRefresh': 'Friendly File Explorer：所选项目已不可用。请刷新后重试。',
	'gallery.error.cannotRenameRoot': 'Friendly File Explorer：无法在这里重命名 Friendly File Explorer 中打开的文件夹。',
	'gallery.error.cannotDeleteRoot': 'Friendly File Explorer：无法在这里删除 Friendly File Explorer 中打开的文件夹。',
	'gallery.input.renameFolder': '重命名文件夹 "{0}"',
	'gallery.input.renameFile': '重命名文件 "{0}"',
	'gallery.error.failedToDelete': 'Friendly File Explorer：删除 {0} 个项目失败：{1}',
	'gallery.dialog.delete.titleTrashOne': '删除 {0} 个项目？',
	'gallery.dialog.delete.titleTrashOther': '删除 {0} 个项目？',
	'gallery.dialog.delete.titlePermanentOne': '永久删除 {0} 个项目？',
	'gallery.dialog.delete.titlePermanentOther': '永久删除 {0} 个项目？',
	'gallery.dialog.delete.trashDetail': '所选项目将被移到系统回收站。',
	'gallery.dialog.delete.permanentDetail': '所选项目将被永久删除，且无法撤销。',
	'gallery.dialog.delete.folderDetail': '文件夹将被递归删除，包括其中的非图片文件。',
	'gallery.dialog.delete.buttonTrash': '删除',
	'gallery.dialog.delete.buttonPermanent': '永久删除',
	'gallery.dialog.delete.moreNames': '…以及另外 {0} 项',
	'gallery.error.generic': 'Friendly File Explorer：{0}',
	'itemKind.folder': '文件夹',
	'itemKind.image': '图片',
	'itemKind.file': '文件',

	// ----- utils -----
	'utils.error.workingFolderNotFound': 'Friendly File Explorer：找不到工作文件夹，请打开一个文件夹后重试',
	'utils.error.nameEmpty': '名称不能为空',
	'utils.error.nameInvalid': '名称无效',
	'utils.error.namePathSeparators': '名称不能包含路径分隔符',
	'utils.error.nameControlChars': '名称不能包含控制字符',
	'utils.error.nameWindowsChars': '名称不能包含 < > : " | ? *',
	'utils.error.nameTrailing': '名称不能以空格或点结尾',
	'utils.error.nameReserved': '该名称在 Windows 上是保留名称',

	// ----- HTML shell / toolbar -----
	'html.toolbar.goUp': '返回上级文件夹（Backspace）',
	'html.toolbar.goUpAlt': '返回上级文件夹',
	'html.toolbar.refresh': '刷新',
	'html.toolbar.refreshAlt': '刷新',
	'html.toolbar.expandAll': '展开所有文件夹',
	'html.toolbar.expandAllLabel': '全部展开',
	'html.toolbar.collapseAll': '折叠所有文件夹',
	'html.toolbar.collapseAllLabel': '全部折叠',
	'html.toolbar.pathAria': '当前文件夹路径',
	'html.toolbar.pathTitle': '当前文件夹路径 — 点击可编辑',
	'html.toolbar.loading': '正在加载…',
	'html.toolbar.searchPlaceholder': '搜索文件（Ctrl+F）',
	'html.toolbar.searchAria': '搜索文件',
	'html.toolbar.deleteTitle': '删除所选项目（Delete）',
	'html.toolbar.deleteAlt': '删除所选项目',
	'html.toolbar.viewGridTitle': '网格视图（当前文件夹）',
	'html.toolbar.viewGridAlt': '网格视图',
	'html.toolbar.viewListTitle': '列表视图（当前文件夹）',
	'html.toolbar.viewListAlt': '列表视图',
	'html.toolbar.viewRecursiveTitle': '递归视图（所有文件，可展开）',
	'html.toolbar.viewRecursiveAlt': '递归视图',
	'html.toolbar.sortBy': '排序方式',
	'html.sort.name': '名称',
	'html.sort.ext': '文件类型',
	'html.sort.size': '文件大小',
	'html.sort.ctime': '创建日期',
	'html.sort.mtime': '修改日期',
	'html.sort.orderTitle': '切换排序方向',
	'html.sort.orderAlt': '排序方向',
	'html.column.name': '名称',
	'html.column.size': '大小',
	'html.column.ext': '类型',
	'html.column.mtime': '修改日期',
	'html.column.ctime': '创建日期',
	'html.list.folderType': '文件夹',
	'html.folderBar.fileCountOne': '{0} 个文件',
	'html.folderBar.fileCountOther': '{0} 个文件',
	'html.empty.loading': '正在加载…',

	// ----- viewer -----
	'viewer.title': 'Friendly File Explorer：查看器',

	// ----- webview runtime -----
	'webview.menu.cut': '剪切',
	'webview.menu.copy': '复制',
	'webview.menu.paste': '粘贴',
	'webview.menu.moveToFolder': '移动到文件夹…',
	'webview.menu.rename': '重命名',
	'webview.menu.delete': '删除',
	'webview.menu.copyPath': '复制路径',
	'webview.menu.copyRelativePath': '复制相对路径',
	'webview.menu.reveal': '在 VS Code 资源管理器中显示',
	'webview.menu.newFolder': '新建文件夹',
	'webview.empty.missingFolder': '此文件夹已不存在。按 Up 打开其父文件夹，或按刷新重试。',
	'webview.empty.noMatches': '没有与 "{0}" 匹配的项目。',
	'webview.empty.noFiles': '此文件夹中没有文件或子文件夹。',
	'webview.empty.noFilesTree': '此文件夹树中没有文件。',
	'webview.status.selected': '已选中 {0} 项',
	'webview.status.folderOne': '{0} 个文件夹',
	'webview.status.folderOther': '{0} 个文件夹',
	'webview.status.fileOne': '{0} 个文件',
	'webview.status.fileOther': '{0} 个文件',
	'webview.status.matchOne': '{0} 个匹配项',
	'webview.status.matchOther': '{0} 个匹配项',
	'webview.path.clickToEdit': '点击可编辑文件夹路径',
	'webview.meta.type': '类型：{0}',
	'webview.meta.folder': '文件夹',
	'webview.meta.zeroBytes': '0 字节',
	'webview.meta.dimensions': '尺寸：{0}',
	'webview.meta.location': '位置：{0}',
	'webview.meta.size': '大小：{0}',
	'webview.meta.modified': '修改时间：{0}',
	'webview.meta.created': '创建时间：{0}',
	'webview.meta.contains': '包含 {0}，{1}',
};

let active: Record<MessageKey, string> = en;
let activeLocale: Locale = 'en';

/** Resolve the UI language from VS Code's display language. */
export function initI18n() {
	const language = (vscode.env.language || 'en').toLowerCase();
	activeLocale = language.startsWith('zh') ? 'zh-cn' : 'en';
	active = activeLocale === 'zh-cn' ? zhCn : en;
}

/** Translate `key`, substituting `{0}`, `{1}`, ... with the given arguments. */
export function t(key: MessageKey, ...args: Array<string | number>): string {
	const template = active[key] ?? en[key] ?? key;
	if (args.length === 0) { return template; }
	return args.reduce<string>(
		(message, value, index) => message.split(`{${index}}`).join(String(value)),
		template,
	);
}

export function locale(): Locale {
	return activeLocale;
}

/** BCP-47 tag for `Intl` / `toLocaleString` in the webview. */
export function intlLocale(): string {
	return activeLocale === 'zh-cn' ? 'zh-CN' : 'en-US';
}

/** Value for the HTML `lang` attribute. */
export function htmlLang(): string {
	return activeLocale === 'zh-cn' ? 'zh-CN' : 'en';
}

/** Message table passed to the webview (it cannot import this module). */
export function getWebviewMessages(): Record<string, string> {
	return active;
}
