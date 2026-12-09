# Viewer 模块

覆盖 `src/viewer/`。整体背景见 `docs/architecture.md`。

- `viewer.ts`：`ViewerWebview implements vscode.CustomReadonlyEditorProvider`，viewType `fexp.viewer`；`supportsMultipleEditorsPerDocument: true`，`retainContextWhenHidden: true`。
- `resolveCustomEditor()` 用 `getWebviewContent()` 生成 HTML：`<img id="image" src="<asWebviewUri>">` 包在 `#container` 中。
- `script.js`：调用 panzoom（`minZoom: 0.6`）实现缩放 / 平移。
- 资源：`src/viewer/style.css`、`src/viewer/script.js`（运行时加载）；panzoom 通过 nonce 脚本从 `https://unpkg.com/panzoom@9.4.0/...` 引入。
- CSP：`script-src 'nonce-...'`、`style-src ${webview.cspSource}`、`img-src ${webview.cspSource} https:`。

## 画廊选择跟随
- `gallery.ts` 在 `vscode.open` 前调用 `prepareLinkedViewer(uri, rootUri, name, gallery)`；`resolveCustomEditor()` 匹配同一 URI 时把该面板登记为 linked viewer，并把画廊根目录加入 `localResourceRoots`（递归视图的选择都在根目录下）。已经解析过的面板按 URI 存在 `viewersByUri`，再次打开同一图片会直接复用链接，不会因为 `resolveCustomEditor` 未触发而丢失跟随；如果该面板的 `<img>` 已被跟随换成别的图片，`prepareLinkedViewer()` 会先恢复成本文档的图片。
- `ViewerEntry.shownUri` / `shownName` 是画廊希望显示的图片，`deliveredUri` 是 webview 确认已显示的图片（成功 `postMessage` 或刚加载的 HTML）。`revealLinkedViewer(uri, gallery)` 在 linked viewer 已显示该图片时 `reveal` 标签页并返回 true，画廊据此跳过 `vscode.open`，避免因文档 URI 不变而开出内容重复的新标签页。
- 画廊发来 `POST.gallery.selectionChanged` 后，`showLinkedImage(uri, name, gallery)` 用 `webview.postMessage({ command: 'POST.viewer.setImage', src })` 原地替换 `#image`；`script.js` 在换图前 `dispose()` 旧的 panzoom 并清掉容器内联 transform，再重新创建（panzoom 9.x 没有公开的 reset），同时扩展端更新面板标题。选择是非图片、文件夹或多选时扩展端不调用。
- `script.js` 加载后先发 `POST.viewer.ready`；`syncLinkedImage()` 以 `shownUri` 与 `deliveredUri` 的差值为准决定是否下发，未就绪时什么都不发、就绪/重新可见时重试，避免打开后立刻按方向键时消息因监听器尚未挂上而丢失。webview 因 `localResourceRoots` 变化重建时 `ready` 重置并把新 HTML 记为已交付。
- 隐藏的后台 webview 收不到 `postMessage`（返回 false），`deliveredUri` 不更新；`onDidChangeViewState` 在面板重新可见时调用 `syncLinkedImage()` 补发。因此快速切换后切回 Viewer 标签页也能看到最后选中的图片。
- 如果新图片不在当前 `localResourceRoots` 下（画廊已导航到其他驱动器），`ensureResourceRoot()` 先用图片 URI 本身比较（画廊根目录是普通文件夹，能覆盖递归视图里的所有图片），确实越界时才扩展根并重建 webview 文档，同时重新生成 HTML（此时不能再靠 postMessage，因为脚本实例已被替换）。`file` scheme 用 `utils.getResourceAnchor()`（一次覆盖整个驱动器/共享）；非 `file` scheme 的锚点就是文件自身，因此改用 `utils.getParentUri()`（同一文件夹的后续图片不再触发重建）。
- `vscode.open` 异步返回，`resolveCustomEditor()` 可能晚于用户在画廊里继续按方向键；链接建立时通过 `LinkedViewerOwner.getLinkedImage()` 重放画廊最近一次单选图片（`GalleryWebview.lastSelectedImage`），覆盖“open 已发出但 linkedViewer 尚未登记”的窗口。
- 面板 dispose 后从 `viewersByUri` / `linkedViewer` 移除；同一时间只有一个 linked viewer（最近一次从画廊打开的 Viewer），且 `ViewerEntry.owner` 记录来源 `GalleryWebview` 实例：只有打开它的那个画廊面板的 `selectionChanged` 能改图，打开多个画廊时不会互相抢 Viewer。
- `pendingLink` 只用于紧跟在 `vscode.open` 后的 `resolveCustomEditor` 握手：已存在的 Viewer 在第二列时 `vscode.open` 直接复用标签页，不再设置 pending；只有被用户挪到其他列的旧标签页可能需要新编辑器时才设置。pending 10 秒后自动过期，避免之后从资源管理器或 Split Editor 打开同一图片时被意外链接。
