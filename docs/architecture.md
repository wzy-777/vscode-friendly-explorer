# 架构

## 概览
- 扩展入口 `src/extension.ts`：`activate()` 依次调用 `utils.readPackageJSON` → `telemetry.activate` → `gallery.activate` → `viewer.activate`；`deactivate()` 反向释放。
- 打包：Webpack 只把 `src/extension.ts` 及其 TS 依赖打成 `dist/extension.js`（`package.json` 的 `main` 指向它）。
- 激活事件（`package.json`）：`onCommand:fexp.openGallery`、`onWebviewPanel:fexp.gallery`、`onCustomEditor:fexp.viewer`。

## 两个功能入口
1. **Gallery**（`src/gallery/gallery.ts`）：命令 `fexp.openGallery` → `WebviewPanel`（viewType `fexp.gallery`，`enableScripts` + `retainContextWhenHidden`）。类似 Windows 资源管理器，一次浏览**一个文件夹**：
   - 用 `utils.readFolder()`（只做一次 `workspace.fs.readDirectory`）读取当前文件夹的直接子文件夹与**所有文件**，不递归。每个文件条目的 `isImage` 由 `package.json` 的图片扩展名决定：图片渲染缩略图，其他文件渲染文件类型图标（`HTMLProvider` 的扩展名→`assets/file*.svg` 映射），双击用 `vscode.open` 打开（图片进 Viewer，其他文件进默认编辑器）。`size`/`mtime`/`ctime` 通过 `statsLoaded: false` 延后：`responseView` 只发送排序后的 ID 与计数，webview 虚拟滚动、只挂载视口窗口；扩展端只 stat 窗口内条目并按批推送 `POST.gallery.responseMetadata`。只有按 size/mtime/ctime 排序才做一次全量 stat。所有消息携带 `generation`，新扫描会取消旧扫描。
   - 双击子文件夹进入；工具栏 Up 按钮（或 Backspace / Alt+Up，macOS 为 Cmd+Up）返回父文件夹，直到文件系统根（`canNavigateUp()`）。工具栏路径框显示当前文件夹的完整路径（`utils.getDisplayPath()`，本地 Windows 为 `C:\…`，远程/POSIX 为 `/…`）；点击后可直接编辑，按 Enter 跳转到输入的文件夹（绝对路径、`file://` URI、相对当前文件夹的路径以及带引号的 Windows 路径均可）。`localResourceRoots` 用 `utils.getResourceAnchor()` 扩到驱动器根（`file:///c:/`）或 UNC 共享根（`file://server/share`）；非 `file` scheme 保持精确目录（旧版 VS Code 按 fsPath 校验，scheme 根可能不包含远端 Windows 的驱动器路径）。Windows 上 `file:///` 不是驱动器路径的父级，`utils.isEqualOrParentUri()` 按 fsPath 比较并忽略大小写；路径框里以 `/` 开头的输入按当前驱动器解析，裸 `\\server` 视为无效。因此工作区之外的 Up/路径跳转通常不会改动 webview options；只有跨驱动器/authority 时 `ensureResourceRoot()` 才更新 `webview.options.localResourceRoots`，而 VS Code 此时会重建 webview 文档，所以这一步应尽量避免。
   - 三种视图：**grid / list**（当前文件夹的直接内容）与 **recursive**（当前根目录下全部文件，用 `utils.readRecursiveGroups()` 按文件夹分组、可展开/折叠；遵循 `files.exclude` 与 `search.exclude`，默认空文件夹不显示，`fexp.recursive.showEmptyFolders` 开启后以 0 个文件分组显示无直接文件的文件夹）。列表视图的列头可排序（name / size / ext / mtime / ctime，升降序）；递归视图用同一个排序控件对每组内文件排序。排序时扩展端只发送新的 `responseView`（ID 顺序），webview 只重算虚拟窗口并按需请求 HTML；grid <-> list 切换不重扫。
   - **虚拟滚动**：webview 维持完整 ID 模型，DOM 只挂载视口内 + overscan 的条目（grid 固定 210px 行高、list 固定 36px、recursive 按组前缀和计算），缺失条目通过 `POST.gallery.requestItems` / `responseItems` 分页获取。100k 文件的文件夹首屏只建几百个节点。
   - **搜索**：工具栏搜索框（`Ctrl/Cmd+F`）按名称子串过滤完整模型，扩展端过滤后发送新的 `responseView`；搜索仍走同一套虚拟滚动。导航到别的目录会清空搜索。
   - 在内容区右键可打开自定义上下文菜单，提供 Cut/Copy/Paste、Move to Folder（逐层浏览文件夹的 QuickPick）、Rename、Delete、Copy Path / Copy Relative Path、Reveal、New Folder。**New Folder** 在当前文件夹或右键的文件夹/分组里创建文件夹（`utils.validateFolderName()` 校验、自动避开重名），**Delete** 可删除菜单快照中的文件、文件夹或递归分组头；当前画廊根目录本身（含 recursive 中根目录文件的根分组栏）拒绝删除。
   - 方向键在完整 ID 模型上移动单选：grid 按列、list 逐行、recursive 组内 Up/Down 与跨组 Left/Right，并自动把目标行滚到粘性表头下方；打开图片后焦点留在画廊，可继续用方向键切换大图。
   - 多选（Ctrl/Cmd+Click、Shift+Click、框选、Ctrl/Cmd+A）后可以删除；在 grid/list 中拖到子文件夹、在 recursive 中拖到文件夹标题即可移动。
   - 右键菜单提供 **Cut / Copy / Paste**（默认在窗口内所有 Friendly Explorer 标签页间共享的 URI 剪贴板，可用 `fexp.clipboard.shareAcrossTabs` 关闭回到每面板独立；文件与文件夹都支持，文件夹递归复制；粘贴前检查重名、剪贴板内重名和“目标位于源文件夹内部”）、**Copy Path / Copy Relative Path**（`POST.gallery.copyPaths`；绝对路径用 `utils.getAbsolutePath()`，`file` URI 取 `uri.fsPath`、其他 scheme 用 `getDisplayPath()`；相对路径用 `utils.getRelativePath()`，相对当前画廊根目录、根为 `.`，Windows 用反斜杠，越界回退绝对路径；多选按视图顺序每行一个）以及 **Reveal in VS Code Explorer**（`revealInExplorer`）。`Ctrl/Cmd+X` / `Ctrl/Cmd+C` / `Ctrl/Cmd+V` 是同一组操作的键盘入口（粘贴目标是当前根目录，扩展端会先等待进行中的导航提交）；展示的文件名/文件夹名是可选文本，拖选名称文本时 `Ctrl/Cmd+C` 复制文本，`Ctrl/Cmd+X` 仍剪切条目。
   - 文件操作全部通过 `vscode.workspace.fs`（删除 / `rename` 移动），因而兼容远程文件系统。
2. **Viewer**（`src/viewer/viewer.ts`）：`CustomReadonlyEditorProvider`，viewType `fexp.viewer`，接管 `package.json` selector 匹配的图片扩展名。从画廊打开的 Viewer 会被登记为 linked viewer：画廊方向键/单击切换选中项时，扩展端把新图片 `asWebviewUri` 后通过 `POST.viewer.setImage` 推给该面板，原地替换大图（不新开标签页），画廊根目录同时加入 `localResourceRoots` 以覆盖递归视图中的图片。

各模块的深入细节见 `src/gallery/AGENTS.md`、`src/viewer/AGENTS.md`。

## Webview 资源加载
- `HTMLProvider`（`src/html_provider.ts`）通过 `webview.asWebviewUri(Uri.joinPath(context.extensionUri, ...))` 解析 `src/gallery/script.js`、`src/gallery/style.css`、`assets/*`；Viewer 同理解析 `src/viewer/*`。
- 这些都是运行时文件，未打进 bundle。发布由 `.vscodeignore` 控制：排除 `src/**/*.ts`，保留 js/css 与 `assets/`、`docs/logo-128.png`、`dist/`。

## 数据模型与 ID
- `src/custom_typings.ts` 用 `declare module 'custom_typings'` 定义 `TImage` / `TSubfolder` / `TFolder`（`TFolder` 表示当前文件夹的即时内容）/ `TImageGroup`（递归视图中的一个文件夹分组）；以 `from 'custom_typings'` 引用。`TImage` / `TSubfolder` / `TImageGroup` 都带 `statsLoaded`，区分“已列出”和“已读到 size/mtime/ctime”（文件夹只读 mtime/ctime）；`TImage` 现在代表任意文件条目，用 `isImage` 区分缩略图/文件图标。`TSubfolder` 与 `TImageGroup` 的 mtime/ctime 用于列表列、排序和文件夹悬停属性卡片；属性卡里的“包含 N 个文件夹 / M 个文件”不在扫描或 stat 中读取，而是在首次悬停时按需 `readDirectory`（本地 `file:` 快路径用流式 `opendir` 计数），并随 `generation` 失效。
- 图片缩略图由 `src/gallery/thumbnails.ts` 的 `ThumbnailStore` 在扩展宿主用 `sharp` 懒生成（尺寸由 `fexp.thumbnails.gridPx` 默认 256、可选 160/192/224/256/288/320 与 `fexp.thumbnails.listPx` 默认 48、可选 24/32/48/64 决定；均等比例缩放、不裁剪，List 由 `.list-thumb` 的 `object-fit: contain` 完整显示），原子写入 `globalStorageUri/thumbnails/v1/`，再通过 `webview.asWebviewUri()` 提供给 webview。`responseView` 之后前端按挂载窗口发送 `requestThumbnails`，扩展端按张回 `responseThumbnails`；HTML 初始只带占位图与 `data-original`，因此原图不会提前下载。缓存文件名包含 bucket、输出尺寸、解码器版本与源文件 mtime/size 指纹（规范化 URI + schema 版本决定目录），watcher 的 create/change/delete 会删除对应目录，`fexp.thumbnails.maxCacheMB` / `maxAgeDays` 控制后台 GC；`fexp.thumbnails.concurrency`（1~12，默认 4）控制并发生成缩略图的数量。工具栏的 **Regenerate thumbnails** 按钮（递归视图按钮右侧）会清空缓存并重扫、刷新所有已打开的画廊。sharp 是可选加速器：`require` 失败、格式不支持（SVG/GIF/BMP/ICO）或文件超限时回退原图。
- ID 由 `utils.itemId()` 生成：对规范化 URI（`utils.itemUriKey()`；Windows `file` URI 先把解码后的 authority/path/query/fragment 转小写再重新编码，消除 workspace 根与 `findFiles` 的盘符/路径大小写差异，也避免百分号编码阻止 `Ü`/`ü` 等非 ASCII 大小写折叠）取 `hash256()`，即 `'H' + sha256(...)` 截断 16 位；folder 与 image 都用完整 URI，避免不同 scheme/authority 下相同路径冲突。
- webview 与扩展之间用 **ID** 指定条目（打开、导航、删除、移动），扩展端再解析回 `vscode.Uri`，因此远程路径不会退化为本地路径。
- `utils.readFolder()` 是直接内容扫描的唯一构造点，`utils.readRecursiveGroups()` 用 `workspace.findFiles('**/*', buildScanExclude(...))` 构造递归分组（显式合并 `files.exclude` + `search.exclude`，因为 `findFiles` 默认只应用 `files.exclude`）；`fexp.recursive.showEmptyFolders` 开启时还会以有界并发用 `workspace.fs.readDirectory` 遍历目录树（跳过排除路径和符号链接目录），为没有直接文件的目录补充 0 个文件的分组。两者都不逐个 `stat`。`utils.statAll()` 负责有界并发的统计：默认只 stat webview 当前窗口内的条目，按 size/mtime/ctime 排序时才全量 stat。`stat` 失败的条目保持 `statsLoaded: false`（列表显示 “—”，按时间/大小排序时排在末尾）。

## 支持格式
- 唯一来源是 `package.json` 的 `customEditors[0].selector[0].filenamePattern`；`utils.getImageExtensions()` 正则解析，`readFolder()` / `readRecursiveGroups()` 用它决定条目的 `isImage`（进而决定缩略图还是文件图标，大小写不敏感）。所有文件都会被列出；别再维护第二份图片扩展名列表。

## 遥测
- `src/telemetry.ts` 包装 `@vscode/extension-telemetry`。仅当全局 `telemetry.telemetryLevel` 为 `all` / 未设置，且扩展级 `telemetry.fexp.isTelemetryEnabled` 未关闭时上报。
- 事件清单在根目录 `telemetry.json`，新增事件需同步。

## CSP 与 nonce
- `utils.nonce` 是模块级固定值（非每次随机）。
- Gallery：`default-src 'none'`；`script-src 'nonce-...'`；`style-src` / `font-src` / `img-src` 用 `webview.cspSource`（`img-src` 另允许 `https:`）。
- Gallery 的 `headHTML()` 还注入一个带 nonce 的内联脚本，提供 `window.__FEXP_I18N__`（当前语言文案表）与 `window.__FEXP_LOCALE__`；`script.js` 用 `tr()` 读取。JSON 中的 HTML 特殊字符（如 `<`）会被转义，防止提前闭合脚本。改注入内容时保持 nonce。
- Viewer：`script-src 'nonce-...'`，并额外从 `https://unpkg.com` 加载 panzoom（`img-src` 允许 `cspSource https:`）。
- 不要用 `style-src 'unsafe-inline'`；动态定位（框选矩形）通过 CSSOM 设置 `element.style` 是允许的。
