# ADR-0010：main 永远等于上游，特性分支开发，每月 rebase

- 状态：draft
- 日期：2026-12-10
- 关联：C10、Q7、R8、A4

## 背景

本 fork 的价值来自“上游壳 + 本地的 TUI 会话模式”。如果本地提交堆在 `main` 上、或把上游 merge 进特性分支，历史会分叉，升级/对比/回滚都会变复杂。上游节奏很快，三周五个版本。

## 决策

- `main` **始终等于** `upstream/main`；不在 `main` 上提交。
- 开发在 `feat/terminal-first`（以及后续小分支）上进行。
- 每月 `git fetch upstream && git rebase upstream/main`；冲突优先保留上游，再重新应用本地改动。
- 新代码隔离在 `tui-session`/`tui-hooks`/`web-svelte/src/tui-session`；上游文件只做最小 hook。
- 本地文档放 `docs/terminal-first/`；不改上游 `docs/site/` 与 `docs/adr/`。
- 不把本地历史 merge 回 `main`；需要发布时用 squash/PR，让 `main` 仍可 fast-forward 到上游。

## 后果

- 随时可以 `git diff upstream/main...feat/terminal-first` 看清本地改动。
- 升级上游只需 rebase，不需要解决分叉历史。
- 需要纪律：任何“临时提交到 main”都会破坏这个模型。
- 如果上游改了同一处，rebase 冲突需要手工解决；改动面越小越容易。

## 备选

- **main 上直接开发**：升级/回滚困难，容易和上游分叉。
- **merge upstream 到特性分支**：历史噪音大，diff 不干净。
- **硬分叉/vendoring**：失去上游修复与性能改进。

## 证据

- 当前 fork 已把 `main` 快进到上游 `8687905`，并删除本地逃生舱分支。
- 上游发布节奏：1.5.0 → 1.9.0 约三周。
