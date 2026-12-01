# Viewer 模块

覆盖 `src/viewer/`。整体背景见 `docs/architecture.md`。

- `viewer.ts`：`ViewerWebview implements vscode.CustomReadonlyEditorProvider`，viewType `fexp.viewer`；`supportsMultipleEditorsPerDocument: true`，`retainContextWhenHidden: true`。
- `resolveCustomEditor()` 用 `getWebviewContent()` 生成 HTML：`<img id="image" src="<asWebviewUri>">` 包在 `#container` 中。
- `script.js`：调用 panzoom（`minZoom: 0.6`）实现缩放 / 平移。
- 资源：`src/viewer/style.css`、`src/viewer/script.js`（运行时加载）；panzoom 通过 nonce 脚本从 `https://unpkg.com/panzoom@9.4.0/...` 引入。
- CSP：`script-src 'nonce-...'`、`style-src ${webview.cspSource}`、`img-src ${webview.cspSource} https:`。
