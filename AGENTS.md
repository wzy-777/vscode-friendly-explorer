# AGENTS.md

本仓库是 VS Code 扩展 **Friendly File Explorer**（`wzy-777.friendly-explorer`）：Windows 资源管理器式的单文件夹文件浏览/整理（图片显示缩略图，其他文件显示类型图标）+ 递归分组视图 + 图片查看器，重点面向远程/云开发。TypeScript + Webpack，最低 VS Code `1.65.0`。

## 常用命令

```bash
npm install           # 安装依赖
npm run compile       # webpack 开发构建 -> dist/extension.js
npm run watch         # webpack 监听构建
npm run package       # webpack 生产构建（hidden-source-map）
npm run lint          # eslint src --ext ts
npm run compile-tests # tsc 编译测试到 dist/（不是 out/）
npm run local-deploy  # vsce package 打包 .vsix
npm run deploy        # vsce publish（需 VSCE_PAT；CI 在 production 分支执行）
```

- 测试用 `.vscode/launch.json` 的 **"Run Test"**（F5），工作区必须是 `src/test/samples`。详见 `docs/testing.md`。
- 命令行可用 `npm test`（先编译测试到 `dist/`，再运行 `dist/test/runTest.js`，自动以 `src/test/samples` 为工作区）；CI 的 Test 工作流在 Ubuntu 上用 `xvfb-run -a npm test` 执行同一套测试。需要已有 VS Code 安装或无网络时，优先用 launch 配置（详见 `docs/testing.md`）。

## 必须遵守的规则

1. **Webview 资源不走 Webpack**：`src/**/*.js`、`src/**/*.css`、`assets/` 由 `context.extensionUri` 在运行时直接加载。不要把它们移出 `src/`，也不要在 `.vscodeignore` 里排除；改这些文件无需重新 webpack，但需重载扩展窗口。
2. **支持格式只有一个来源**：`package.json` 的 `contributes.customEditors[0].selector[0].filenamePattern`。`utils.getImageExtensions()` 从中解析，别再维护第二份扩展名列表。
3. **activate 顺序**：`src/extension.ts` 中 `utils.readPackageJSON(context)` 必须先于 `telemetry.activate()`（reporter 构造依赖 `packageJSON`）。
4. **消息协议两侧同步**：改动 `POST.gallery.*` 的字段或名称，必须同时改 `src/gallery/gallery.ts` 与 `src/gallery/script.js`。
5. **遥测事件同步登记**：新增或修改事件时更新仓库根目录 `telemetry.json`。
6. **`custom_typings` 是 ambient module**：用 `import { ... } from 'custom_typings'`，不要改成相对路径。
7. **不要削弱 webview CSP**：保持 `utils.nonce`（模块级固定）与 `nonce` / `cspSource` 的正确用法。
8. **本地化**：语言跟随 `vscode.env.language`。manifest 静态文本走 `package.json` 的 `%key%` + `package.nls.json` / `package.nls.zh-cn.json`；运行时文案走 `src/i18n.ts` 的 `t()`，`zhCn` 用 `Record<MessageKey, string>` 强制补齐所有 key；Webview 不能 import i18n，文案表由 `HTMLProvider.headHTML()` 注入为 `window.__FEXP_I18N__`，`script.js` 用 `tr()` 读取。新增文案时同步 `src/i18n.ts` 的中英文条目。

## 什么时候看哪个文件

| 任务 | 先读 |
|---|---|
| 整体架构、扩展入口、数据模型与 ID、遥测、CSP | `docs/architecture.md` |
| 画廊：消息协议、DOM diff、HTML 生成、文件监听、排序 | `src/gallery/AGENTS.md` |
| 查看器：缩放/平移、CSP 与外部脚本 | `src/viewer/AGENTS.md` |
| 跑测试、加测试、测试样例 | `docs/testing.md` |
| 命令、配置项、支持格式的权威定义 | `package.json` |
| 版本变更、功能历史 | `CHANGELOG.md` |
| 演示图与图片来源 | `docs/photo_credits.md` |
