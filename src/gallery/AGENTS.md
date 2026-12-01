# Gallery 模块

覆盖 `src/gallery/` 与 `src/html_provider.ts`。整体背景见 `docs/architecture.md`。

## 文件
- `gallery.ts`：`GalleryWebview`（每个面板一个实例），注册命令、扫描当前文件夹、处理消息、导航、删除/移动、文件监听。
- `sorter.ts`：`CustomSorter`。
- `script.js` / `style.css`：webview 前端（运行时加载，不经 webpack）。
- `watcher.ts`：**当前为空文件**。
- `../html_provider.ts`：生成 webview HTML 片段与列表样式。

## 视图模型
三种视图模式：
- **grid / list**：当前文件夹的直接内容（`utils.readFolder()`，不递归）。子文件夹 + 受支持格式的图片；文件夹在前，按名称升序。
- **recursive**：当前根目录下全部图片，用 `utils.readRecursiveGroups()`（`workspace.findFiles` + `getImageGlob()`）按文件夹分组，组按路径升序，可展开/折叠；组内图片按当前排序规则。
- 图片按 `valueName`（name / ext / size / ctime / mtime）+ `ascending` 排序，并列时按名称升序。
- `utils.readFolder()` 读取 `TFolder`（`uri` / `path` / `name` / `images[]` / `subfolders[]`）；`utils.readRecursiveGroups()` 读取 `TImageGroup[]`；类型定义在 `custom_typings`。
- **两阶段扫描**：`readFolder()` / `readRecursiveGroups()` 只发一次 `readDirectory` / `findFiles`，条目的 `size`/`mtime`/`ctime` 先留空（`statsLoaded: false`），面板和首屏内容因此不必等待逐条 `stat`。随后 `utils.statAll()` 以有界并发（32）在后台补齐，`gallery.ts` 按批（200 条）通过 `POST.gallery.responseMetadata` 推送；新扫描会取消旧扫描（generation + `CancellationToken`）。
- 尚未加载元数据的条目在按 size/mtime/ctime 排序时排到最后；全部加载完成后扩展端重新排序并发送 `POST.gallery.responseOrder`。
- 递归导航不再重复调用 `readFolder()`（只构造根目录 stub），recursive 视图只需要根的 `name`/`path`。
- grid <-> list 共享同一份数据，切换时不重扫；只有跨 recursive 边界才重建 watcher 并重新扫描。

## 双向消息协议
扩展端 `gallery.ts` 的 `messageListener` ↔ 前端 `script.js`。命令以 `POST.gallery.` 前缀：

前端 → 扩展端：
- `requestContentDOMs`：请求全量内容；扩展端为每个条目生成 HTML，以 JSON 字符串回传。
- `requestSort`：`{ valueName, ascending }`；排序后只下发 `responseOrder`（ID 顺序），不重建 HTML；前端发现 ID 缺失时回退到 `requestContentDOMs`。
- `setViewMode`：`{ viewMode: "grid" | "list" | "recursive" }`；grid <-> list 只重渲染缓存数据；跨 recursive 边界才重建 watcher 并重扫。
- `navigate`：`{ folderId }`，进入当前视图中的直接子文件夹。
- `navigateUp`：进入父文件夹（扩展端用 `utils.getParentUri()` 计算；`canNavigateUp()` 限制在 workspace 文件夹内，避免超出 webview 的 `localResourceRoots`）。导航消息通过 `queueNavigation()` 串行执行，连续快速点击 Up 不会丢失层级。
- `refresh`：重新扫描当前文件夹。
- `openImageViewer`：`{ itemId, preview }`；扩展端用 `vscode.open` 在第二列打开；双击为常驻（`preview: false`）。
- `deleteItems`：`{ ids: string[] }`；扩展端弹确认框后用 `workspace.fs.delete`。**只有本地工作区**（`vscode.env.remoteName` 为空且 scheme 为 `file`）使用系统 Trash；远程工作区（远程扩展宿主把 `vscode-remote:` 映射成 `file:`，但 UI 侧提供程序没有 Trash 能力）与虚拟文件系统一律永久删除。
- `moveItems`：`{ ids: string[], targetFolderId }`；扩展端检查重名后用 `workspace.fs.rename` 移动。recursive 模式下目标是分组文件夹，已在目标文件夹内的图片会被过滤。

扩展端 → 前端：
- `responseContentDOMs`：`content` 为 JSON 字符串，包含 `generation`（用于丢弃过期消息）、`root { name, path, canGoUp }`、`viewMode`、`sort`，以及：
  - grid/list：`folders { id: { html } }`、`images { id: { html } }`。
  - recursive：`groups { id: { barHtml, label, images: { id: { html } } } }`（`folders` / `images` 为空对象）。
- `responseMetadata`：`{ command, generation, images: { id: { size, mtime, ctime, changed } }, folders: { id: { mtime, ctime } }, done }`。`changed` 在“mtime 与上次已知值不同”或“watcher 收到该 URI 的 change 事件”时为 true，前端据此给 `data-src` 追加 cache-buster 并重新加载；其余字段原地更新 `data-meta` 与列表列。
- `responseOrder`：`{ command, generation, viewMode, folders: id[], images: id[], groups: [{ id, images: id[] }] }`。排序后只发送顺序，前端复用已有 DOM 节点重排；若前端缺少某个 ID，则回退到 `requestContentDOMs`。
- `responseError`：`{ command, generation }`。扫描/导航失败且没有新内容可发时，前端据此清除 Loading 状态（只接受不早于当前 generation 的错误）。

**ID 而非路径**：前端只发送条目 ID，扩展端从当前活动视图的数据（`contents` 或 `recursiveGroups`）解析 `vscode.Uri`，避免 webview 伪造路径，也保证远程 URI 不丢失 scheme/authority。

## 客户端 DOM diff
`DOMManager.updateGlobalDoms()`：
- grid/list：文件夹与图片节点都按 ID 复用；需要新建时把 HTML 拼接后一次性 `template.innerHTML` 批量解析（超过阈值时），再用 `DocumentFragment` 插入，避免逐条解析。
- recursive：`.folder-group`、`.folder-bar` 与组内图片都按 ID 复用；bar 只原地更新 `label`、计数、折叠状态与箭头，不重新解析；折叠状态保存在 `gCollapsedGroups`，切回 recursive 或排序/刷新后保留，换目录时清空。
- `responseOrder` 直接重排已有节点；`responseMetadata` 原地更新元数据/列表列/缩略图 cache-buster，不重建元素。
- 移除元素前会对其中未加载的 `img[data-src]` 执行 `unobserve`，避免 IntersectionObserver 累积分离节点。
- 按排序后的顺序插入，保留懒加载状态与滚动。
- 选择集按 ID 保留，刷新后自动剔除已消失的条目；选择更新采用新旧集合差量，而非每次全量 toggle。
- 框选在开始时按文档坐标缓存所有条目矩形，mousemove 只做纯算术判断；内容/排序/折叠/窗口大小变化时失效缓存。`generation` 不匹配的 metadata/order 消息会被忽略。

## 交互
- 单击选中；Ctrl/Cmd+Click 切换；Shift+Click 按 DOM 顺序选区间；空白处拖拽框选（支持边缘自动滚动）；Ctrl/Cmd+A 全选；Esc 清除；Delete 删除；Enter 打开单个选中项。
- 双击图片打开查看器；双击文件夹进入（grid/list）。
- HTML5 拖拽：图片条目 `draggable`，拖到 `.folder-item`（grid/list 的子文件夹卡片，或 recursive 的 `.folder-bar`）上移动；自身/选中文件夹不能作为目标；扩展端再次校验重名与自包含。
- recursive 的文件夹栏单击展开/折叠、双击进入该文件夹；工具栏 Expand All / Collapse All 只在该模式显示。
- 工具栏：Up、Refresh、删除、grid/list/recursive 切换、排序下拉与升降序箭头；列表表头可点击排序。

## 排序（`sorter.ts`）
- grid/list：文件夹始终排在图片前；按当前列排序：`name` 跟随升/降序，`mtime` / `ctime` 按时间排序，`ext` / `size` 对文件夹无意义，回退为名称升序。
- recursive（`sortRecursive()`）：分组按路径升序，组内图片按当前列 + 方向。
- 图片按 `valueName` + `ascending`；文本字段用缓存的 `Intl.Collator`（构造时从设置 `sorting.byPathOptions.*` 读取一次），并列按名称升序。
- 按 size/mtime/ctime 排序时，`statsLoaded === false` 的条目排在最后；元数据加载完成后扩展端重新排序并下发 `responseOrder`。
- 排序只重排节点，不重新生成或传输 HTML。

## 文件监听
`GalleryWebview.createFileWatcher()`：
- grid/list：`RelativePattern(rootUri, '*')`，监听当前文件夹的直接子项。
- recursive：`RelativePattern(rootUri, getImageGlob())`，递归监听所有受支持图片（分组只包含有图片的文件夹）。
- create / change / delete 都做 250ms 防抖后的**全量重扫**（列表阶段仍只有一次 `readDirectory` / `findFiles`，统计在后台进行）；change 通过比较新 `mtime` 与上次已知值（`knownMtimes`），或 watcher 记录的 change URI，在 metadata 批里标记 `changed`。
- 正在导航（`navigationPending > 0`）时 watcher 刷新会延后（`refreshQueued`），在导航队列排空后再执行，避免取消用户发起的目录切换；导航失败时用当前 listing 重新对齐 generation 并清除 Loading。
- 跨 recursive 边界切换视图/导航时重建 watcher 并清除待执行的刷新定时器；面板销毁时清理定时器、扫描 token 与 watcher。grid <-> list 不重建 watcher。
- grid <-> list 切换不重建 watcher、不重扫。
- 外部对更深层目录的结构改动不会反映到 grid/list 视图（进入该目录或点 Refresh 后可见）。
