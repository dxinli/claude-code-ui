# ADR-0004：保留上游壳与 Node/TS daemon，改动隔离、持续 rebase

- 状态：draft
- 日期：2026-12-10
- 关联：C10、R8、R11

## 背景

“除了会话区外和参考完全一样”不是样式问题，而是功能面问题：上游有 604 个 Svelte 组件、约 12.8 万行非测试代码、209 种 client message。把 UI 移植到另一个后端等于重平台，工期和一致性都不可控。

本 fork 的基线是上游 `main` @ `8687905`（post-1.9.0），上游研发节奏很快（三周五个版本）。

## 决策

- 保留上游的 **Svelte 5 壳**与 **Node/TS daemon**；不引入第二个后端。
- 只新增 **TUI Session mode** 与其所需的最小协议/路由/组件。
- `main` 永远等于 `upstream/main`；开发在 `feat/terminal-first` 等特性分支。
- 新代码放新目录（`tui-session`、`tui-hooks`、`web-svelte/src/tui-session`）；上游文件只做最小 hook。
- 每月 `git rebase upstream/main`；冲突优先保留上游，再重新应用本地改动。
- 本地文档放 `docs/terminal-first/`，不修改上游 `docs/site/` 与 `docs/adr/`。

## 后果

- “除会话区外”天然一致，上游测试与性能优化直接继承。
- 需要接受 Node 22 + native `node-pty` + Svelte 构建链的运维复杂度；daemon RSS 比单二进制 Go 高。
- 上游 API/组件变动会带来 rebase 成本；必须保持改动面小。
- 不能随意改上游公共行为；需要改时先写 ADR 并评估冲突。

## 备选

- **Go 后端 + 上游 UI**：运维更简单，但要实现上游协议/数据层，约 3–6 个月，且一致性不可保证。
- **重写 UI**：6–12 个月，像素/行为一致性风险最高。
- **硬分叉**：短期自由，长期无法跟随上游修复与性能改进。

## 证据

- 上游规模：604 个 Svelte 组件、约 12.8 万行非测试 TS/Svelte、209 种 client message。
- 上游 1.5.0 → 1.9.0 的发布节奏（约三周）。
- 上游 `docs/adr/0016-svelte-5-replaces-react-for-the-web-ui.md`：Svelte 壳的长任务/重载优于 React。
