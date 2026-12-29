# 测试

测试是 **electron 集成测试**（`@vscode/test-electron` + Mocha `tdd` UI），在扩展宿主内运行，不是普通单测。

## 运行
- 首选：`.vscode/launch.json` 的 **"Run Test"**（F5）。工作区 `src/test/samples`，入口 `dist/test/suite/index`。
  - 工作区必须是 `src/test/samples`，因为 `extension.test.ts` 断言 `utils.getCwd()` 末尾为该路径。
- 入口 `src/test/suite/index.ts` 用 glob `**/**.test.js` 收集用例。
- 跑单个用例：在对应 `test(...)` 上加 `.only`，或临时调整 glob。

## 命令行运行
- `npm test` 会先执行 `pretest`（编译测试到 `dist/`、webpack 构建、lint），再运行 `node ./dist/test/runTest.js`，脚本会下载 VS Code 并以 `src/test/samples` 为工作区启动扩展宿主测试。
- `runTest.ts` 的 `launchArgs` 与 F5 的 “Run Test” 配置保持一致（工作区必须是 `src/test/samples`，因为 `extension.test.ts` 断言 `utils.getCwd()` 末尾为该路径）。
- CI 的 `Test` 工作流在 Ubuntu 上用 `xvfb-run -a npm test` 执行同样的测试。

## 测试样例
- `src/test/samples/generate.py`（Pillow）生成示例图片，产物被 gitignore：`src/test/samples/folder*`、`env/`。

## ⚠️ 待核实：web 支持
- `CHANGELOG.md` 1.0.0 称已放弃 web 扩展支持；但 `package.json` 仍保留 `open-in-browser`（`vscode-test-web`）脚本。当前是否仍可用未核实。
