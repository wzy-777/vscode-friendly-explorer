# 测试

测试是 **electron 集成测试**（`@vscode/test-electron` + Mocha `tdd` UI），在扩展宿主内运行，不是普通单测。

## 运行
- 首选：`.vscode/launch.json` 的 **"Run Test"**（F5）。工作区 `src/test/samples`，入口 `dist/test/suite/index`。
  - 工作区必须是 `src/test/samples`，因为 `extension.test.ts` 断言 `utils.getCwd()` 末尾为该路径。
- 入口 `src/test/suite/index.ts` 用 glob `**/**.test.js` 收集用例。
- 跑单个用例：在对应 `test(...)` 上加 `.only`，或临时调整 glob。

## ⚠️ 待核实：npm test 路径不一致
- `package.json` 的 `test` 执行 `node ./out/test/runTest.js`，但 `compile-tests` / `pretest` 输出到 `dist/`，仓库中也没有 `out/` 目录。
- 未实际运行验证；直接 `npm test` 很可能失败。优先用 launch 配置，确认后再决定是否修正脚本。

## 测试样例
- `src/test/samples/generate.py`（Pillow）生成示例图片，产物被 gitignore：`src/test/samples/folder*`、`env/`。

## ⚠️ 待核实：web 支持
- `CHANGELOG.md` 1.0.0 称已放弃 web 扩展支持；但 `package.json` 仍保留 `open-in-browser`（`vscode-test-web`）脚本。当前是否仍可用未核实。
