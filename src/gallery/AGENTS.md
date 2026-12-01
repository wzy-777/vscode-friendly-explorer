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

## 双向消息协议
扩展端 `gallery.ts` 的 `messageListener` ↔ 前端 `script.js`。命令以 `POST.gallery.` 前缀：

前端 → 扩展端：
- `requestContentDOMs`：请求全量内容；扩展端为每个条目生成 HTML，以 JSON 字符串回传。
- `requestSort`：`{ valueName, ascending }`；排序后重新下发内容。
- `setViewMode`：`{ viewMode: "grid" | "list" | "recursive" }`；切换后扩展端重扫相应数据、重建 watcher 并下发内容。
- `navigate`：`{ folderId }`，进入当前视图中的直接子文件夹。
- `navigateUp`：进入父文件夹（扩展端用 `utils.getParentUri()` 计算；`canNavigateUp()` 限制在 workspace 文件夹内，避免超出 webview 的 `localResourceRoots`）。导航消息通过 `queueNavigation()` 串行执行，连续快速点击 Up 不会丢失层级。
- `refresh`：重新扫描当前文件夹。
- `openImageViewer`：`{ itemId, preview }`；扩展端用 `vscode.open` 在第二列打开；双击为常驻（`preview: false`）。
- `deleteItems`：`{ ids: string[] }`；扩展端弹确认框后用 `workspace.fs.delete`（本地优先 Trash，其余永久删除）。
- `moveItems`：`{ ids: string[], targetFolderId }`；扩展端检查重名后用 `workspace.fs.rename` 移动。recursive 模式下目标是分组文件夹，已在目标文件夹内的图片会被过滤。

扩展端 → 前端：
- `responseContentDOMs`：`content` 为 JSON 字符串，包含 `root { name, path, canGoUp }`、`viewMode`、`sort`，以及：
  - grid/list：`folders { id: { status, html } }`、`images { id: { status, html } }`。
  - recursive：`groups { id: { barHtml, images: { id: { status, html } } } }`（`folders` / `images` 为空对象）。

**ID 而非路径**：前端只发送条目 ID，扩展端从当前活动视图的数据（`contents` 或 `recursiveGroups`）解析 `vscode.Uri`，避免 webview 伪造路径，也保证远程 URI 不丢失 scheme/authority。

## 客户端 DOM diff
`DOMManager.updateGlobalDoms()`：
- grid/list：文件夹节点每次响应重建（数量少）；图片节点按 ID 复用；`status === "refresh"` 或视图模式变化时重建并追加 cache-buster。
- recursive：`.folder-group` 复用，`.folder-bar` 每次响应重建以更新计数/图标；组内图片同样按 ID 复用；折叠状态保存在 `gCollapsedGroups`，切回 recursive 或排序/刷新后保留，换目录时清空。
- 按排序后的顺序 `replaceChildren`，保留懒加载状态与滚动。
- 选择集按 ID 保留，刷新后自动剔除已消失的条目。

## 交互
- 单击选中；Ctrl/Cmd+Click 切换；Shift+Click 按 DOM 顺序选区间；空白处拖拽框选（支持边缘自动滚动）；Ctrl/Cmd+A 全选；Esc 清除；Delete 删除；Enter 打开单个选中项。
- 双击图片打开查看器；双击文件夹进入（grid/list）。
- HTML5 拖拽：图片条目 `draggable`，拖到 `.folder-item`（grid/list 的子文件夹卡片，或 recursive 的 `.folder-bar`）上移动；自身/选中文件夹不能作为目标；扩展端再次校验重名与自包含。
- recursive 的文件夹栏单击展开/折叠、双击进入该文件夹；工具栏 Expand All / Collapse All 只在该模式显示。
- 工具栏：Up、Refresh、删除、grid/list/recursive 切换、排序下拉与升降序箭头；列表表头可点击排序。

## 排序（`sorter.ts`）
- grid/list：文件夹始终排在图片前；按当前列排序：`name` 跟随升/降序，`mtime` / `ctime` 按时间排序，`ext` / `size` 对文件夹无意义，回退为名称升序。
- recursive（`sortRecursive()`）：分组按路径升序，组内图片按当前列 + 方向。
- 图片按 `valueName` + `ascending`；文本字段用 `localeCompare(..., options)`，`options` 来自设置 `sorting.byPathOptions.*`（构造时读取一次）；并列按名称升序。

## 文件监听
`GalleryWebview.createFileWatcher()`：
- grid/list：`RelativePattern(rootUri, '*')`，监听当前文件夹的直接子项。
- recursive：`RelativePattern(rootUri, getImageGlob())`，递归监听所有受支持图片（分组只包含有图片的文件夹）。
- create / change / delete 都做 250ms 防抖后的**全量重扫**；change 通过比较 `mtime` 标记 `status: "refresh"`。
- 切换视图/导航时重建 watcher；面板销毁时清理定时器与 watcher。
- 外部对更深层目录的结构改动不会反映到 grid/list 视图（进入该目录或点 Refresh 后可见）。
