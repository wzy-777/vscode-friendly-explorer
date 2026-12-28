# Gallery 模块

覆盖 `src/gallery/` 与 `src/html_provider.ts`。整体背景见 `docs/architecture.md`。

## 文件
- `gallery.ts`：`GalleryWebview`（每个面板一个实例），注册命令、扫描当前文件夹、处理消息、导航、删除/移动、文件监听。
- `clipboard.ts`：`GalleryClipboard`（窗口内所有画廊面板的 Cut/Copy 剪贴板：默认共享并广播，可切换为每面板独立）与 `clipboardStateMessage()` / `clipboardMatches()` 纯函数。
- `thumbnails.ts`：`ThumbnailStore`（sharp 懒加载、磁盘缓存、原子写入、GC）与可生成格式/桶的纯函数。
- `sorter.ts`：`CustomSorter`。
- `script.js` / `style.css`：webview 前端（运行时加载，不经 webpack）。
- `watcher.ts`：**当前为空文件**。
- `../html_provider.ts`：生成 webview HTML 片段与列表样式。

## 视图模型
三种视图模式：
- **grid / list**：当前文件夹的直接内容（`utils.readFolder()`，不递归）。子文件夹 + 所有文件；文件夹在前，按名称升序。
- **recursive**：当前根目录下全部文件，用 `utils.readRecursiveGroups()`（`workspace.findFiles('**/*')`，显式传入 `utils.getScanExcludePatterns()` 合并后的 `files.exclude` + `search.exclude`；`findFiles` 默认不遵循 `search.exclude`/`.gitignore`）按文件夹分组，组按路径升序，可展开/折叠；组内文件按当前排序规则。默认空文件夹不会出现在分组里；`fexp.recursive.showEmptyFolders`（默认 false）开启后，`readRecursiveGroups()` 额外以有界并发遍历目录（剪掉排除路径、不进入符号链接目录），为没有直接文件的文件夹补上 `images: []` 的分组（空文件夹及只含子文件夹的中间目录都会显示为 0 个文件的分组；搜索激活时这些空分组仍按文件过滤结果隐藏）。分组 URI 的父目录路径由 `utils.getParentFolderPath()` 规范化（盘符根保持 `/c:/`，否则 `Uri.fsPath` 会退化成盘符相对的 `c:`）；`moveItems` 判断条目是否已在目标组内时复用同一函数，两边必须同步。
- 每个文件条目带 `isImage`（由 `package.json` 的图片扩展名决定）：图片渲染缩略图，其他文件按扩展名映射到 `assets/file*.svg` 图标（`html_provider.ts` 的 `fileIconKey()`）。非图片条目只 stat、不生成缩略图 URL。
- **缩略图**：`fexp.thumbnails.enabled`（默认 true）时，`canGenerateThumbnail()` 支持的格式（jpg/jpeg/png/webp/avif 等）在 HTML 里先输出占位图 + `data-original` + `data-thumb="1"`，**不带 `data-src`**，因此原图不会提前下载。前端在 `renderView()` 后按挂载窗口发送 `requestThumbnails`，扩展端用 `ThumbnailStore` 懒生成网格尺寸 `fexp.thumbnails.gridPx`（默认 256，仅可选 160/192/224/256/288/320，grid/recursive 共用）或列表尺寸 `fexp.thumbnails.listPx`（默认 48，仅可选 24/32/48/64）的 WebP（均按 `fit: 'inside'` 等比例缩小、不裁剪、不放大，list 输出宽高比与原图一致，前端 `.list-thumb` 用 `object-fit: contain` 完整显示；设置变更时全局监听更新 `ThumbnailStore.setSizes` 并刷新所有面板，缓存键和文件名包含实际尺寸，因此不同档位互不复用），缓存到 `globalStorageUri/thumbnails/v1/<id前两位>/<id>/<bucket>-<px>.<decoderToken>.m<源mtime>s<源size>.webp`（原子写入；文件名嵌入输出尺寸、解码器版本与源文件 mtime/size 指纹，跨会话复用同名缓存文件，源 mtime 非正数时不复用，命中时刷新缓存文件 mtime 作为最近使用时间供 GC 淘汰），再按张推送 `responseThumbnails`。缓存键由规范化后的 URI + schema 版本 + bucket + 输出尺寸 + 解码器版本 + 源 mtime/size 决定；watcher 的 create/change/delete 会 `invalidate()` 删除对应目录（并取消该图在途解码，避免旧结果写回）。工具栏的 **Regenerate thumbnails** 按钮（递归视图按钮右侧，缩略图不可用时隐藏）发送 `regenerateThumbnails`：清空共享缓存并重扫所有已打开面板，前端随新 `responseView` 重置缩略图状态并按需重新生成。SVG、动图 GIF、BMP、ICO 以及 sharp 不可用/超限（64MB、100MP）的文件回退原图。缓存清理由 `maxCacheMB`（默认 200）与 `maxAgeDays`（默认 30）在激活后后台执行。
- 文件夹条目（grid/list 的 `TSubfolder` 与 recursive 的 `TImageGroup`）也只 stat `mtime`/`ctime`；grid 文件夹卡片与 recursive 文件夹栏用同一套 `.tooltip` + `data-meta` 机制显示悬停属性（名称、Type、Location、Contains、Modified、Created）。recursive 的文件夹栏在 `postItems` 请求时按 group id 加入可见 stat。**Contains** 行的直接子项计数是懒加载的：首次悬停文件夹卡片/栏时前端发 `requestFolderCounts`，扩展端才 `readDirectory`（`file:` 快路径用 `node_fs.fastCountEntries()` 的流式 `opendir`），结果按 generation 缓存在 `folderCounts`；滚动、stat 批次和普通刷新都不读取目录内容。
- 文件按 `valueName`（name / ext / size / ctime / mtime）+ `ascending` 排序，并列时按名称升序。
- `utils.readFolder()` 读取 `TFolder`（`uri` / `path` / `name` / `images[]` / `subfolders[]`，其中 `images[]` 现在包含所有文件条目）；`utils.readRecursiveGroups()` 读取 `TImageGroup[]`；类型定义在 `custom_typings`。
- **两阶段扫描 + 按需 stat**：`readFolder()` / `readRecursiveGroups()` 只发一次 `readDirectory` / `findFiles`，条目的 `size`/`mtime`/`ctime` 先留空（`statsLoaded: false`）。webview 只请求当前可见窗口条目的 HTML，扩展端同时只 stat 这些条目（有界并发 16、每批 64），通过 `POST.gallery.responseMetadata` 推送。只有按 size/mtime/ctime 排序才启动一次全量 stat（`startStatsAll`，并发 32、每批 200）；全部加载完成后重新排序并发送新的 `responseView`。新扫描会取消旧扫描（generation + `CancellationToken`）。
- **虚拟滚动**：`responseView` 只携带排序后的 ID 数组与计数，不携带条目 HTML。webview 维持完整 ID 模型，但 DOM 中只挂载视口内 + overscan 的条目；滚动时按固定行高计算窗口并向扩展端请求缺失条目的 HTML（`requestItems` / `responseItems`）。grid 行高 210px、list 行高 36px、recursive 文件夹栏 34px，这些常量必须与 `style.css` 的 `grid-auto-rows` / `--fexp-row-height` / `.folder-bar` 高度保持一致。
- **搜索**：工具栏搜索框（`Ctrl/Cmd+F` 聚焦）按名称子串过滤完整模型；扩展端在 `rebuildView()` 里过滤 folders / images / recursive groups，搜索结果仍走同一套虚拟滚动。recursive 中分组标签/路径命中时保留该组全部文件，否则只保留文件名命中的文件。导航到别的目录会清空搜索，刷新/排序/切换视图保留。
- 尚未加载元数据的条目在按 size/mtime/ctime 排序时排到最后；全量 stat 完成后扩展端重新排序并发送新的 `responseView`。
- 递归导航不再重复调用 `readFolder()`（只构造根目录 stub），recursive 视图只需要根的 `name`/`path`。
- grid <-> list 共享同一份数据，切换时不重扫；只有跨 recursive 边界才重建 watcher 并重新扫描。

## 双向消息协议
扩展端 `gallery.ts` 的 `messageListener` ↔ 前端 `script.js`。命令以 `POST.gallery.` 前缀：

前端 → 扩展端：
- `requestView`：请求当前视图模型（`responseView`）。
- `requestItems`：`{ generation, revision, ids: string[] }`；请求当前窗口缺失条目的 HTML。扩展端返回 `responseItems`，并顺带 stat 这些条目。`revision` 不匹配（期间发生了排序/搜索/刷新）时丢弃。
- `requestFolderCounts`：`{ id: string }`；文件夹悬停卡首次显示时请求它的直接子项数量。扩展端从 `itemById`（非图片）或 `groupById` 解析 URI，按 generation 缓存并回 `responseFolderCounts`；同一 id 的并发请求合并为一次。前端只在该卡片是文件夹且尚无 `folderCount` 时发送。
- `requestThumbnails`：`{ bucket: "grid" | "list", ids: string[] }`；请求当前挂载窗口内图片的缩略图。前端只发送本视图尚未请求过的 id（`gThumbRequested` 去重），每批最多 1000。扩展端从 `itemById` 解析 URI，按 `canGenerateThumbnail()` 过滤，交给共享的 `ThumbnailStore`（全局并发由 `fexp.thumbnails.concurrency` 配置，默认 4、范围 1~12、同 key 合并）。
- `setSearch`：`{ query: string }`；按名称子串过滤完整模型并下发新的 `responseView`。
- `requestSort`：`{ valueName, ascending }`；扩展端排序后下发新的 `responseView`（仍是 ID 模型，不重建全量 HTML）。按 size/mtime/ctime 排序会额外启动一次全量 stat。
- `setViewMode`：`{ viewMode: "grid" | "list" | "recursive" }`；grid <-> list 只重渲染缓存数据；跨 recursive 边界才重建 watcher 并重扫。
- `navigate`：`{ folderId }`，进入当前视图中的直接子文件夹。
- `navigateUp`：进入父文件夹（扩展端用 `utils.getParentUri()` 计算；`canNavigateUp()` 在存在父目录时返回 true）。导航消息通过 `queueNavigation()` 串行执行，连续快速点击 Up 不会丢失层级。
- `navigateToPath`：`{ path: string, requestId: number }`；扩展端用 `utils.resolveFolderPath()` 把路径框输入（绝对路径 / `file://` URI / `//server/share` / 相对路径 / 带引号的 Windows 路径）解析成 URI，校验它确实是文件夹后跳转。Windows 上以 `/` 开头的输入按当前驱动器解析（`/Users` → `C:\Users`，驱动器根的 `..` 归一为驱动器根），只有服务器没有共享名的 `\\server` / `//server` 视为无效路径。`requestId` 会原样带回 `responseView` 或 `responseError`，前端据此只结束自己那次请求（避免无关消息清掉 pending）。`localResourceRoots` 在创建面板时就用 `utils.getResourceAnchor()` 覆盖驱动器根（`file:///c:/`）或 UNC 共享根（`file://server/share`）；非 `file` scheme 用**精确目录**而不是 scheme 根（旧版 VS Code 按 fsPath 校验，scheme 根可能不包含远端 Windows 的驱动器路径）。Windows 上 `file:///` 不等于驱动器根，`utils.isEqualOrParentUri()` 也按 fsPath 比较并忽略大小写。正常导航不会改 options；只有跨驱动器/authority 时 `ensureResourceRoot()` 才更新 `webview.options.localResourceRoots`，而 VS Code 此时会重建 webview 文档。
- `refresh`：重新扫描当前文件夹。
- `regenerateThumbnails`：清空共享的 `ThumbnailStore` 缓存（会取消所有在途解码）后重扫所有已打开的 `GalleryWebview`；等待当前面板的导航队列提交后再执行，同一时刻只运行一次（并发请求共享同一个任务）。即使发起面板在清空缓存期间关闭，其余面板仍会刷新。完成后向发起面板回 `regenerateDone`；前端在新的 `responseView` 到达时会清空缩略图 URL/已请求集合并重新请求可见缩略图，但 busy/spinner 状态保持到 `regenerateDone` 才结束。
- `openImageViewer`：`{ itemId, preview }`；扩展端用 `vscode.open` 在第二列打开。图片会进入 Viewer 自定义编辑器，其他文件进入默认编辑器；双击为常驻（`preview: false`）。图片打开时扩展端先调用 `viewer.prepareLinkedViewer()`，让该 Viewer 跟随画廊选择；`preserveFocus` 对图片为 `true`，焦点留在画廊，打开后可以直接按方向键。因为跟随只替换 webview 里的 `<img>`（编辑器文档 URI 不变），如果 linked viewer 已经显示该图片，`revealLinkedViewer()` 直接 `reveal` 该标签页并跳过 `vscode.open`，避免出现内容相同的新标签页。
- `selectionChanged`：`{ itemId: string | null }`；选择变化时发送（相同 id 不重复发送，多选与清空为 `null`）。扩展端解析当前视图中的 `itemId`，仅当它是图片时记录到 `lastSelectedImage` 并调用 `viewer.showLinkedImage()`，把已链接 Viewer 的大图原地换成新图片；文件夹、非图片文件和多选不改变 Viewer。`lastSelectedImage` 也是 `LinkedViewerOwner.getLinkedImage()` 的返回值：Viewer 在 `resolveCustomEditor` 完成链接时会重放它，避免 `vscode.open` 尚未 resolve 时到达的选择丢失。
- `deleteItems`：`{ ids: string[] }`；扩展端用 `resolveDisplayedItems()` 解析当前显示的条目（recursive 分组头/空文件夹分组也解析成文件夹），弹确认框后用 `workspace.fs.delete`。右键菜单的 **Delete**（以及菜单打开时按 `Delete`/macOS `Backspace` 按菜单快照执行）与工具栏按钮、`Delete` 键共用入口。当前画廊根目录本身会被拒绝（与 Rename 相同的双向 `isEqualOrParentUri` 检查）：recursive 中直接位于根目录的文件会形成一个根分组栏，右键该栏的 Delete 在前端禁用、后端也返回 `gallery.error.cannotDeleteRoot`，绝不对 `rootUri` 调用递归删除。**只有本地工作区**（`vscode.env.remoteName` 为空且 scheme 为 `file`）使用系统 Trash；远程工作区（远程扩展宿主把 `vscode-remote:` 映射成 `file:`，但 UI 侧提供程序没有 Trash 能力）与虚拟文件系统一律永久删除。多个条目通过 `utils.mapConcurrent()` 有界并发删除，不再逐个等待 RPC。并发默认 16（`fexp.fileOperationConcurrency`，clamp 到 1-32），系统 Trash 与非 `file` scheme 上限 8。
- `createFolder`：`{ parentFolderId?: string }`；扩展端在右键的文件夹/分组（缺省为当前根目录）里用 `showInputBox` 询问名称（默认 "New Folder"、自动避开重名，`utils.validateFolderName()` 校验），然后 `workspace.fs.createDirectory` 并 `refresh()`。recursive 视图且 `fexp.recursive.showEmptyFolders` 关闭时不显示空文件夹，因此成功后提示切换到 Grid/List；开启时新文件夹直接以 0 个文件分组出现，只在非根目录创建时提示创建位置。
- `renameItem`：`{ itemId: string }`；重命名选中的文件/文件夹（recursive 分组头也算文件夹）。扩展端从 `itemById` / `groupById` 解析 URI，用 `showInputBox` 预填当前名称（文件只预选主干、不含扩展名，文件夹全选）并以 `utils.validateFolderName()` 校验；目标已存在时提示并重新询问，绝不覆盖。大小写改名（`utils.fileNameKey()` 相等）是同一路径，先走 `fastCaseRename()`；其余走 `fastRename()` / `workspace.fs.rename(overwrite: false)`。完成后 `refresh()` 并回 `selectItem` 选中新 ID（ID 是规范化 URI 的哈希，改名后通常会变；Windows 上仅大小写变化时 ID 可能保持不变）。当前根目录自身不可在此重命名。
- `cutItems` / `copyItems`：`{ ids: string[] }`；扩展端把 ID 解析成 URI 存入剪贴板（跨导航/刷新有效）。默认（`fexp.clipboard.shareAcrossTabs` 为 true）窗口内所有画廊面板共享同一个剪贴板（`src/gallery/clipboard.ts` 的 `GalleryClipboard`），写入后向所有已打开面板广播 `clipboardState`；关闭设置时每个面板各自保存，只通知自己。条目的 ID 是规范化 URI 的哈希（Windows `file` URI 会整体转小写，避免 workspace 根 `/D:/...` 与 `findFiles` 返回的 `/d:/...` 生成不同 ID），所以同一文件/文件夹在不同视图/面板中的置灰 id 一致。watcher 收到 `delete` 时会延迟 500ms 重新 `stat` 相关剪贴板源（避开原子保存的 delete/create 对），已不存在的条目会被剔除并广播。`cutItems` 同时让前端把条目置灰；`copyItems` 不置灰。recursive 中代表当前画廊根目录的根分组栏会被拒绝（`gallery.error.cannotCutOrCopyRoot`），避免通过 Cut/Copy 把根目录整体移走或递归复制；前端右键菜单和菜单打开时的 `Ctrl/Cmd+X`/`C` 也对其禁用。切换设置会清空共享与本地两种存储并让每个面板收到空状态；关闭最后一个面板时共享剪贴板也会清空。
- `pasteItems`：`{ targetFolderId?: string, settleNavigation?: boolean }`；把剪贴板内容复制或移动到目标文件夹（缺省为当前根目录；在哪个面板粘贴就解析哪个面板的目标，使用共享剪贴板时同样如此）。目标为空时（键盘入口，或右键空白处打开的菜单）带 `settleNavigation: true`：扩展端先 `await navigationQueue`（导航提交后再解析根目录），并在等待前快照剪贴板，避免等待期间 Cut/Copy 替换待粘贴内容；菜单的显式文件夹目标不等待，防止导航提交后旧 id 在新 listing 中失效。ID 同时从 `contents` 和 `recursiveGroups` 解析：视图切换时 `viewMode` 先变、数组后更新，webview 仍显示并选中旧视图的条目。文件夹复制是递归的；粘贴前检查重名、剪贴板内重名和“目标位于源文件夹内部”，有冲突时整体中止。批量 ≥64 且目标是 `file:`、宿主为 Windows/Linux 时，用一次 `readDirectory` 快照代替逐项 `stat` 预检（macOS 的大小写折叠/NFC-NFD 与虚拟 FS 仍走逐项 `stat`）。扩展端用 `GalleryClipboard.tryBeginPaste()` 在窗口范围内串行化粘贴：另一个标签页仍在粘贴时，新粘贴请求会被拒绝并提示 `gallery.info.pasteInProgress`，不会并发 rename/copy 同一批源文件。进入串行区后若剪贴板已被前面的粘贴消费（Cut 被清空或只剩失败子集，`clipboardConsumedByPaste()`），等待过的粘贴直接结束，不再按旧快照重复移动。粘贴预检会先 `stat` 每个源 URI：只有 `FileNotFound`/`EntryNotFound` 才视为失效并跳过（并提示 `gallery.info.clipboardItemsGone`），若当前剪贴板仍等于本次快照，还会同时剔除这些条目并广播；等待期间剪贴板已被其他 Cut/Copy 替换时不会改动新剪贴板。其他 `stat` 错误保留条目，由实际文件操作报告。cut 粘贴成功后剪贴板只保留失败项（无失败则清空），共享模式下会广播给所有面板以清除其他标签页的置灰状态；若等待/粘贴期间剪贴板已被 Cut/Copy 替换则不清理新内容。
- `revealItem`：`{ itemId }`；执行 `revealInExplorer` 在 VS Code 资源管理器中选中该文件/文件夹。
- `copyPaths`：`{ ids: string[], relative: boolean }`；把 ID 按 webview 当前展示的视图（`itemById` / `groupById`，与 `revealItem` 一致，避免 grid↔recursive 扫描期间 `viewMode` 已切换导致解析不全）解析成文件/文件夹（recursive 分组头也算文件夹）后写入系统剪贴板（`vscode.env.clipboard.writeText`），多条路径每行一个，按前端发来的完整模型顺序（含折叠分组里的已选项）。解析为空时只提示、不回 `responseError`（不能清掉进行中扫描的 Loading）。`relative: false` 用 `utils.getAbsolutePath()`（`file` URI 取 `uri.fsPath`，已解码百分号转义并使用宿主原生分隔符，Windows 盘符/UNC 与远程 Linux 都能直接粘进终端）；`relative: true` 用 `utils.getRelativePath()`，相对**当前画廊根目录**（不是工作区；根目录本身为 `.`），Windows 文件系统用反斜杠。
- `moveItems`：`{ ids: string[], targetFolderId }`；扩展端并行检查重名后用 `workspace.fs.rename` 移动（同样有界并发；批量 ≥64 时重名预检改用一次 `readDirectory` 快照）。recursive 模式下目标是分组文件夹，已在目标文件夹内的文件会被过滤。取消 / 早退时扩展端回 `responseError` 清除 Loading。
- `moveToFolder`：`{ ids: string[] }`；把选择移动到一个当前 listing 之外的文件夹。用 `resolveClipboardItems()` 解析（recursive 分组头也会解析成文件夹），再打开可逐层浏览的文件夹 QuickPick（`pickMoveTargetFolder()`）：列出当前浏览目录的快选 “Use this folder”、上级目录、画廊根目录/工作区文件夹快捷入口（Windows 去重不区分大小写）以及当前目录的直接子文件夹（选中子文件夹进入下一层，每层重新读取目录并按名称排序，读目录失败时提示并退回）；同时保留 “Enter a folder path…” 入口，用 `showInputBox` 接受与路径框相同的输入（绝对路径 / `file://` URI / UNC / 相对当前根目录），`utils.resolveFolderPath()` 解析后 `stat` 确认是文件夹，无效则提示并重试。目标等于某选中文件夹或其子目录时拒绝（`utils.isEqualOrParentUri`）；选中项包含当前画廊根目录（recursive 根分组栏）时拒绝（`gallery.error.cannotMoveRoot`）；全部条目已在该目录时只提示（`isDirectChildOf()` 在 Windows 上忽略路径大小写）。之后与 `moveItems` 共用 `moveResolvedItems()`（过滤已在目标内的条目、重名预检、快路径 rename、刷新与 watcher 抑制），遥测事件为 `gallery.messageListener.moveToFolder`。
- **`file:` 快路径**：移动/剪切的 rename 与普通文件的 copy 在 `canUseFastFileOperations()` 探针确认 `workspace.fs` 与 Node fs 看到同一资源时（本地窗口或远端扩展宿主），改走 `fs.promises.rename()` / `fs.promises.copyFile(COPYFILE_EXCL)`，绕过每项文件服务的 RPC。目标已存在、跨盘（EXDEV）、权限错误、文件夹/符号链接/特殊文件、虚拟 FS 或探针失败时回退 `workspace.fs`。快路径不触发 `workspace.onDidCreateFiles` 等 FileService 事件，本扩展依赖 watcher + 显式 refresh。

扩展端 → 前端：
- `responseView`：`content` 为 JSON 字符串，包含 `generation`（用于丢弃过期消息）、`revision`（每次视图变化自增，用于丢弃过期的分页响应）、`root { name, path, displayPath, canGoUp }`、`missing`（当前根目录已不存在）、`viewMode`、`sort`、`query`、`thumbnails: { enabled }`（缩略图是否可用）、`imagePrefetchPx`（当前预取边距，前端据此重建 IntersectionObserver）、可选的 `pathRequestId`（仅由 `navigateToPath` 触发的响应携带），以及：
  - grid/list：`folders: id[]`、`images: id[]`（排序 + 搜索过滤后的完整 ID 顺序）。
  - recursive：`groups: [{ id, label, imageIds: id[] }]`（`folders` / `images` 为空数组）。
  - `counts: { folders, files, totalFolders, totalFiles }`（前两个是过滤后的数量，后两个是未过滤总数）。
- `responseItems`：`{ command, generation, revision, requested: id[], items: { id: { html } }, groupBars: { id: { html } } }`。只包含 `requestItems` 要的那一页；`requested` 中未返回的 ID 表示条目已消失，前端不再重复请求。
- `responseMetadata`：`{ command, generation, images: { id: { size, mtime, ctime, changed } }, folders: { id: { mtime, ctime } }, done }`。`changed` 在“mtime 与上次已知值不同”或“watcher 收到该 URI 的 change 事件”时为 true，前端据此给 `data-src` 追加 cache-buster 并重新加载；其余字段原地更新 `data-meta` 与列表列。`folders` 同时覆盖 grid/list 的子文件夹和 recursive 的分组文件夹（id 为分组 id）。默认只覆盖当前可见窗口，`done` 只表示这一批可见 stat 结束。
- `responseFolderCounts`：`{ generation, id, folders, files, error? }`；`requestFolderCounts` 的结果（直接子文件夹数 / 其他条目数）。前端把计数合并进 `gItemMeta` 与元素的 `data-meta`，正在悬停的属性卡会就地刷新；`error: true`（无权限、目录消失、id 不在当前视图）时省略该行且本次 generation 内不重试。
- `responseThumbnails`：`{ generation, bucket, images: { id: { src? , fallback? } }, done }`；按张流式返回。`src` 是 `asWebviewUri()` 生成的缓存文件 URL（`t=` 为缩略图文件自身 mtime，用于失效）；`fallback: true` 表示该格式/文件无法生成，前端改用 `data-original` 的原图。前端把 URL 缓存在 `gThumbUrls`（按 bucket 区分），元素挂载时由 `applyCachedThumbnail()` 复用；缩略图加载失败会先回退原图，再失败才回退占位图，且缩略图的 `onload` 不写 `naturalSize`（避免 tooltip 的 Dimensions 显示缩略图尺寸）。
- `clipboardState`：`{ count, isCut, ids }`；`ids` 只在 cut 时非空，前端据此给条目/分组栏加 `.cut` 置灰样式。`requestView` 响应后也会补发一次。共享模式下扩展端在任意面板 Cut/Copy 后向所有面板广播最新状态（其他面板的 Paste 菜单与 `Ctrl/Cmd+V` 随即可用，并置灰同 URI 的条目）。前端在 `cutItems` / `copyItems` 时也会乐观调用 `applyClipboardState`，让置灰与 Ctrl/Cmd+V 立即可用；扩展端解析失败时会补发一次真实状态来回滚。
- `pasteDone`：粘贴消息处理结束（成功、冲突、取消、提前返回）时由扩展端在 `finally` 中发送；前端据此清除键盘粘贴的 `gPastePending`。`gPastePending` 本身参与 `renderLoading()`（显示 spinner）与菜单 Paste 的 disabled 判断，因此等待/执行导航后的粘贴期间进度可见、重复粘贴与菜单粘贴被正确禁用，即使导航 `responseView` 已提前清掉 `gOperationBusy`。
- `selectItem`：`{ itemId }`；重命名完成、`refresh()` 已下发新 `responseView` 后发送。前端只在新 ID 属于当前 `folders` / `images`（recursive 为 `imageIds`）时把它设为唯一选中项，否则静默忽略。
- `regenerateDone`：`{}`；`regenerateThumbnails` 的清空与全部面板刷新都完成后发送给发起面板；前端据此结束 `gRegeneratingThumbnails`、移除按钮 busy 状态并刷新 loading 指示（普通 `responseView`/`responseError` 不再清除该状态）。
- `responseError`：`{ command, generation, pathRequestId? }`。扫描/导航失败、删除/移动被取消或提前返回、输入路径无效等“不会再发新内容”的情况下，前端据此清除 Loading 状态（只接受不早于当前 generation 的消息）。`pathRequestId` 匹配时才会结束路径框的 pending。

**ID 而非路径**：前端只发送条目 ID，扩展端从当前活动视图的数据（`contents` 或 `recursiveGroups`）解析 `vscode.Uri`，避免 webview 伪造路径，也保证远程 URI 不丢失 scheme/authority。

## 客户端虚拟滚动
`DOMManager.applyView()` / `renderView()`：
- 视图模型是完整的 ID 顺序；DOM 只挂载 `[firstRow - overscan, lastRow + overscan]`。grid 按固定行高 210px + 10px gap 计算行；list 按 36px 行高；recursive 按每组 `34px 文件夹栏 + 1px border + 行数 × 220 + 10px padding` 计算前缀和，二分查找可见组，再在组内按行开窗。
- 用 `paddingTop` / `paddingBottom`（recursive 的组内是 `.group-grid` 的内边距）撑出总滚动高度，因此滚动条长度与全量渲染一致。
- 条目按固定 ID 复用；HTML 未到达时先挂 `.virtual-placeholder` 占位（保持行高），到达后原地替换。HTML 缓存上限 3000 条、元数据 5000 条、分组栏 1000 条，当前挂载条目不淘汰。
- `responseItems` 每批 ≤ 400 个 ID；`revision` 不匹配的分页响应直接丢弃。滚动/排序/搜索以 `requestAnimationFrame` 合并重渲染。
- 排序/刷新/搜索以“sticky 工具栏下方第一条可见条目 + 行内偏移”为滚动锚点恢复位置；recursive 视图记录组内条目和行内偏移，不会跳回分组标题。视口在内容末尾之外时（resize/折叠后的瞬时状态）窗口会被夹到最后一行，避免挂载整棵树。
- recursive：`.folder-group` / `.folder-bar` 按 ID 复用；bar 只原地更新 `label`、计数、折叠状态与箭头（计数文案走 `tr()`，支持中英文；`group.imageIds.length === 0` 的空文件夹分组只渲染 34px 栏、隐藏箭头和 `.group-grid`，不参与折叠切换/方向键导航，但可双击进入、右键操作和作为拖放目标）；折叠状态保存在 `gCollapsedGroups`，排序/刷新/切回视图后保留，换目录时清空；折叠组不挂载组内条目。空分组的滚动锚点按整组栏处理（`captureAnchor`/`restoreAnchor`），避免除零/取到 `undefined` 条目。
- `responseMetadata` 原地更新元数据/列表列/缩略图 cache-buster，不重建元素；未挂载条目的元数据先缓存，重新挂载时应用。
- 原图加载有双重门控：`IntersectionObserver` 只在视口外 `fexp.imagePrefetchPx`（默认 100px）内命中时把图片放进队列（DOM 仍有 3 行 overscan，但不再提前 400px 请求原图），全局最多 `IMAGE_LOAD_CONCURRENCY = 6` 张原图同时加载/解码；元素卸载时会 `unobserve`、移出等待队列并中止在途请求，避免 IntersectionObserver 累积分离节点，也避免快速滚过的大图继续占用带宽。缩略图请求也按同一个预取边距过滤（`requestVisibleThumbnails()` 用 `getBoundingClientRect()`），设置变更时前端重建 observer。
- 缩略图真实图片加载失败时回退到 `data-placeholder`（初始占位图），保留 `data-src` 以便后续 `changed` 元数据重试；tooltip 的 `Dimensions` 只读取真实图片 `onload` 时缓存的 `data-natural-size`，未加载/失败时不显示，避免把占位图的 150×150（或失败时的 0×0）当成原图尺寸；悬停期间图片加载完成或失败会就地刷新提示。
- 选择集按 ID 保留，刷新/搜索后自动剔除已不可见的条目；选择更新采用新旧集合差量。Shift+Click 的区间和 Ctrl+A 使用完整 ID 模型（`getItemOrder()`），不依赖 DOM。
- 框选的命中区域以按下时的**文档坐标**为锚点（滚动只延伸/收缩扫过区域，不会把整个矩形平移走），只在已挂载条目上测量；滚动（滚轮滚动或拖到边缘自动滚动）会先失效测量缓存并重渲染窗口，再按新的挂载窗口重算命中；未挂载但此前已扫过的条目由 `confirmed` 保留。mousemove 仍只做纯算术判断。
- `generation` 不匹配的 `responseView` / `responseMetadata` 消息会被忽略。

## 交互
- 单击选中；方向键切换选中（无修饰键；grid 按列移动，list 逐行移动，recursive 的 Up/Down 留在组内、Left/Right 跨组边界；没有选中时按方向选第一个/最后一个；新条目会滚动到粘性工具栏与列表表头下方）。输入框、下拉框、路径编辑和已打开的右键菜单保留自己的方向键行为。Ctrl/Cmd+Click 切换；Shift+Click 按完整模型顺序选区间（跨越未挂载的窗口也可以）；空白处拖拽框选（默认重新选择；Ctrl/Cmd+拖拽在保留原选择的基础上按条目切换——扫过已选中的取消、未选中的加入；拖到上下边缘自动滚动，拖拽过程中用滚轮滚动也会继续更新命中）；Ctrl/Cmd+A 全选（焦点在按钮/空闲路径框时同样生效；搜索框或路径编辑中保留原生文字全选；全选会清除浏览器文字选区）。Ctrl+A 分支必须 `stopPropagation()`：VS Code webview 宿主会在 keydown 之后再次执行自己的 selectAll（对整个文档 `execCommand('selectAll')`），只 `preventDefault()` 挡不住；`Ctrl/Cmd+X` / `Ctrl/Cmd+C` 作用于当前选择（与右键菜单的 Cut / Copy 等价），`Ctrl/Cmd+V` 粘贴到当前根目录（右键菜单才支持粘贴进某个子文件夹），三者同样 `stopPropagation()`；焦点在真实文本域（搜索框、编辑中的路径框）时保留浏览器原生剪贴板；只有完全落在名称或空闲路径栏文本内的选区才让 `Ctrl/Cmd+C` 走原生复制（`Ctrl/Cmd+X` 始终剪切条目，因为原生 cut 对只读文本没有意义），单击、框选、退出路径编辑都会清除残留文本选区；自定义右键菜单打开时，快捷键按菜单快照的条目/目标执行（右键未选中条目时也是如此），然后关闭菜单；扩展端处理键盘 `pasteItems`（`settleNavigation`）前会等待在途导航提交并快照按下时的剪贴板，所以导航扫描中按 `Ctrl/Cmd+V` 也会落到导航后的目录；Esc 清除；Delete 删除；Enter 打开单个选中项。
- 双击条目名称（`.filename` / `.item-name` / list 的 `.col-name`）与 `F2` 一样触发重命名；双击卡片其他区域仍然打开文件（图片进入 Viewer，其他文件进入默认编辑器）或进入文件夹（grid/list）。recursive 的 `.folder-bar` 双击仍进入该文件夹，其重命名走右键菜单的 **Rename**。
- HTML5 拖拽：文件条目 `draggable`，拖到 `.folder-item`（grid/list 的子文件夹卡片）上移动；recursive 中整个 `.folder-group`（分组栏及其文件网格，包括卡片之间/末尾的空白）都是该组文件夹的放置目标，悬停时整组与分组栏一起高亮（`resolveDropFolder()` 先找 `.folder-group`）。自身/选中文件夹不能作为目标；扩展端再次校验重名与自包含。grid/recursive 卡片只有可见缩略图/图标（`isPointOnRenderedImage()` 优先用 `data-rendered-size`（原图与缩略图加载成功时都写入），回退 `data-natural-size`；`scale-down` 的 letterbox 不算）是无修饰键拖拽的把手：卡片空白区域按下会启动框选；按住 Ctrl/Cmd 从卡片任意非名称位置（含缩略图/图标）拖拽也启动切换式框选而不是移动条目；Shift+Click 仍走区间选择，Shift 按下会临时禁用卡片拖拽直到松开，避免轻微抖动变成移动文件；list 行无修饰键时保持整行拖拽。
- 在内容区右键打开自定义 `.context-menu`：**Cut / Copy / Paste**、**Move to Folder…**、**Rename**、**Delete**、**Copy Path / Copy Relative Path**、**Reveal in VS Code Explorer**、**New Folder**。`.context-menu` 设 `max-height: calc(100vh - 8px)` 与 `overflow-y: auto`，短面板中菜单可滚动而不是被裁掉。Recursive 根分组栏的 Delete、Cut、Copy、Move to Folder 禁用（避免删除、移动或递归复制画廊根目录）。Move to Folder 与 Cut/Copy 一样作用于整个选择（右键未选中条目时只作用于该条目），打开可逐层浏览的文件夹选择器（可进入子文件夹、返回上级、选择当前目录或输入任意路径），用于移动到工作区根目录或任意路径；VS Code 的 Explorer 不接受 webview 拖出的文件，所以跨目录移动走这个入口。Rename 作用于右键的单个条目/分组头（右键空白处时为唯一选中项），多选时只重命名被右键的那一项；Delete 作用于菜单快照的条目（可删除文件夹/分组头）。右键未选中条目时 Cut/Copy/Delete 与 Copy Path/Copy Relative Path 只作用于该条目；右键已选中条目或空白处作用于整个选择。Copy Path 输出可粘进终端的原生绝对路径，Copy Relative Path 相对当前根目录；多选时按视图顺序每行一个。Paste 的目标是右键的文件夹/分组，空白处为当前根目录。菜单支持 Esc、上下键、点击外部/外部滚动/失焦关闭（菜单内部滚动不会关闭），禁用项（空剪贴板的 Paste、多选时的 Reveal）不参与键盘焦点。已打开的菜单在收到共享剪贴板的 `clipboardState` 广播时会同步刷新 Paste 项的禁用状态。
- 文件名/文件夹名是可选文本：mousedown 落在名称上时临时把卡片 `draggable` 设为 false，让浏览器进行文本选择；从缩略图/图标拖动仍然移动条目。非折叠的原生文本选区完全位于名称元素或空闲路径栏内（即用户拖选了文件名/文件夹名/路径文本）时 `Ctrl/Cmd+C` 走浏览器默认复制，不经过条目剪贴板；其他情况下它复制选中的条目（`Ctrl/Cmd+X` 始终剪切条目）。`onContentClick` / `startMarquee` / `onDragStart` / `endPathEdit` / `onPathBlur` 会清除残留的文本选区，避免它劫持条目快捷键；右键菜单打开时快捷键优先按菜单快照执行，不受残留文本选区影响。Shift+Click 名称只禁止拖动卡片，不进入文本拖选，保证区间选择生效。
- recursive 的文件夹栏单击展开/折叠、双击进入该文件夹；工具栏的 Expand All / Collapse All 按钮只在该模式显示，采用「列表 + 向下/向右箭头」图标并带可见文字标签（全部展开 / 全部折叠，`html.toolbar.expandAllLabel` / `collapseAllLabel`），不再放入右键菜单。
- 工具栏：Up、Refresh、可编辑路径框（显示完整路径，单击进入编辑，Enter 跳转、Esc 取消）、弹性空隙、搜索框（右侧紧邻选择/数量信息；`Ctrl/Cmd+F` 聚焦，按名称子串过滤完整模型，Esc 清空）、删除、grid/list/recursive 切换、紧邻递归按钮右侧的重新生成缩略图按钮（仅 `thumbnails.enabled` 时显示，点击清空缓存并刷新）、排序下拉与升降序箭头；列表表头可点击排序。选择信息始终显示 `N selected, X folders, Y files`（未选择时为文件夹/文件数，搜索时为匹配数）；这里的计数是当前视图/搜索结果的数量，不是选中项的构成。
- 路径框的 pending 用自增 `requestId` 关联请求，只有带回相同 id 的 `responseView` / `responseError` 才结束它；IME 组合输入期间（`isComposing` / keyCode 229）的 Enter/Escape 直接忽略。
- 超长路径显示不全时省略号在**左侧**，优先露出路径尾部：`.current-path` 用 `direction: rtl` + `text-align: left`，并用零宽 LRM (`::before`) 保证 POSIX 前导 `/` 与 UNC 前导 `\\` 不被 bidi 重排；进入编辑态（`.editing`）切回 `direction: ltr`。
- Loading 状态由 `renderLoading()` 统一计算：`gScanLoading || gOperationBusy || gPastePending || gPathPending || gRegeneratingThumbnails`。后台 `responseMetadata` 的 `done` 只清扫描 loading，不会提前隐藏删除/移动/跳转/重新生成缩略图的进度。
- 卡片里的文件名最多显示两行（`-webkit-line-clamp`），完整名称在悬停 metadata tooltip 的第一行；文件夹卡片与 recursive 文件夹栏也使用同一 tooltip（`Type: Folder`、`Location`、`Contains`、`Modified`、`Created`，不显示 Size/Dimensions）。`Contains` 的直接子项数量在第一次悬停时异步取得，未返回前不显示该行。文件夹栏的 tooltip 挂在栏下方（`style.css` 的 `.folder-bar .tooltip-text`）。`.filename` 必须是 `flex: 0 0 auto`，否则固定高度的卡片在竖长图片下会把文件名压扁裁切。

## 本地化
- 扩展端文案统一走 `src/i18n.ts` 的 `t()`；语言在 `activate()` 时由 `vscode.env.language` 决定（`zh*` → 简体中文，其余 → 英文）。
- `html_provider.ts` 生成静态 HTML 时用 `t()` / `label()` 填文本，并在 `headHTML()` 注入 `window.__FEXP_I18N__`（当前语言整张表）与 `window.__FEXP_LOCALE__`。
- `script.js` 的运行时文案用 `tr(key, ...args)`；占位符是 `{0}`、`{1}`。日期格式用注入的 locale（`toLocaleString(FEXP_LOCALE, ...)`），不要再硬编码 `en-US`。
- 新增或修改文案时，`src/i18n.ts` 的 `en` 与 `zhCn` 两张表都要补；`Record<MessageKey, string>` 会在编译期检查缺漏。

## 排序（`sorter.ts`）
- grid/list：文件夹始终排在文件前；按当前列排序：`name` 跟随升/降序，`mtime` / `ctime` 按时间排序，`ext` / `size` 对文件夹无意义，回退为名称升序。
- recursive（`sortRecursive()`）：分组按路径升序，组内文件按当前列 + 方向。
- 文件按 `valueName` + `ascending`；文本字段用缓存的 `Intl.Collator`（构造时从设置 `sorting.byPathOptions.*` 读取一次），并列按名称升序。
- 按 size/mtime/ctime 排序时，`statsLoaded === false` 的条目排在最后；全量 stat 完成后扩展端重新排序并下发新的 `responseView`。
- 排序只改变 ID 模型顺序；webview 重算窗口并复用/按需请求条目 HTML，不会全量重排 DOM。
- `sortRecursive()` 必须保持 `TImageGroup` 对象身份（只替换 `images` 数组，不克隆 group）：在途的可见 stat / 全量 stat 通过对象引用回写 `mtime`/`ctime`，克隆 group 会让其后的 stat 结果落在旧对象上，文件夹栏在本次 generation 内永久缺少日期。

## 文件监听
`GalleryWebview.createFileWatcher()`：
- grid/list：`RelativePattern(rootUri, '*')`，监听当前文件夹的直接子项。
- recursive：`RelativePattern(rootUri, '**/*')`，递归监听所有文件（默认分组只包含至少有一个文件的文件夹，空文件夹不显示；`fexp.recursive.showEmptyFolders` 开启时目录的创建/删除也会触发重扫来更新 0 个文件分组）。`isExcludedWatcherPath()` 会丢弃落在 `files.exclude`/`search.exclude` 路径下的事件（例如 `.git/index`、`node_modules`、构建输出），避免这些不会出现在列表里的改动触发全量重扫。
- **根目录自身的存亡**：额外用 `RelativePattern(parentUri, '*')` 监听父级，只在事件 URI 等于 `rootUri` 时刷新；根目录被删除时根 watcher 可能收不到事件。扫描当前根目录得到 `FileNotFound`（兼容 `EntryNotFound` code）时 `refresh()` 走 `setMissingRoot()`：清空 `contents`/`recursiveGroups`、`responseView.missing = true`，前端显示 “This folder no longer exists…” 而不是沿用旧 listing（旧实现会保留占位图和文件名）。其他扫描错误仍用 `resyncAfterFailedScan()` 保留旧 listing。recursive 的 `findFiles` 对缺失根返回空数组而不会抛错，因此空结果会额外 `stat(rootUri)` 来区分“空目录”和“不存在”；这个探测只在 `FileNotFound` 时否决空扫描，`NoPermissions` / `Unavailable` 等瞬时错误按“目录存在”处理。`navigateTo()` 失败时若错误是 `FileNotFound`，会再 stat 当前根目录：根也没了才进入 missing，否则保留旧视图并补排一次刷新（导航会取消待执行的 watcher 刷新）。根目录重建或 Refresh 成功后 `missing` 清除并恢复正常视图；恢复路径重建 watcher 后还要补排一次 `scheduleRefresh()`，避免 `createFileWatcher()` 清掉扫描期间排队的刷新而漏掉新文件。
- create / change / delete 都做 250ms 防抖后的**全量重扫**（列表阶段仍只有一次 `readDirectory` / `findFiles`，统计在后台进行）；change 通过比较新 `mtime` 与上次已知值（`knownMtimes`），或 watcher 记录的 change URI，在 metadata 批里标记 `changed`。
- 扩展自己的删除/移动会先登记 `expectWatcherChange()`（文件按 URI 精确匹配，文件夹按前缀匹配，5s 过期，且只忽略对应的 change type：删除→`delete`，移动源→`delete`、目标→`create`）；随后 watcher 收到的对应事件会被忽略，避免在显式 `refresh()` 之后再全量重扫/重统计一遍，而同路径上的恢复/外部编辑仍会触发刷新。过期条目在登记和收到事件时都会清理。删除/移动本身用 `utils.mapConcurrent()` 有界并发；操作后的 `refresh()` 若失败，扩展端在 `containsAnyItem()` 仍能看到这些条目时会再 `scheduleRefresh()` 一次，避免被抑制的 watcher 事件成为唯一刷新来源而永久显示旧列表。
- 正在导航（`navigationPending > 0`）时 watcher 刷新会延后（`refreshQueued`），在导航队列排空后再执行，避免取消用户发起的目录切换；导航失败时用当前 listing 重新对齐 generation 并清除 Loading。
- 跨 recursive 边界切换视图/导航时重建 watcher 并清除待执行的刷新定时器；面板销毁时清理定时器、扫描 token 与 watcher。grid <-> list 不重建 watcher。
- grid <-> list 切换不重建 watcher、不重扫。
- 外部对更深层目录的结构改动不会反映到 grid/list 视图（进入该目录或点 Refresh 后可见）。
