# Terminal-first fork

> 状态：draft · 2026-12-10 · 基线：upstream `main` @ `8687905`

本目录只描述本 fork 新增的 **TUI Session mode**。上游文档（`docs/site/`、`docs/adr/`、`CONTEXT.md`）保持原样，不在这里改写。

## 为什么做这个 fork

`/ship` 和 `/steward` 是 Claude Code **TUI 内置命令**。SDK 会话的 `system/init` 与 slash command 列表看不到它们，也无法触发 TUI 的补全、确认和权限弹窗。要保留这些能力，会话区必须运行真实的 TUI。

目标不是把 TUI 解析成聊天，而是：

- **会话区**：PTY + tmux 上的真实 `claude`，用终端渲染。
- **语义**：Transcript（只读）+ Hooks（尽力而为）作为旁路。
- **其余 UI**：沿用上游的壳，改动隔离，保持可 rebase。

## 阅读顺序

| 顺序 | 文档 | 回答 |
|---|---|---|
| 1 | [CONSTRAINTS.md](CONSTRAINTS.md) | 什么必须始终成立 |
| 2 | [REQUIREMENTS.md](REQUIREMENTS.md) | 要什么、怎么验收 |
| 3 | [DESIGN.md](DESIGN.md) | 如何实现 |
| 4 | [ACCEPTANCE.md](ACCEPTANCE.md) | 手工/自动验收 |
| 5 | [GLOSSARY.md](GLOSSARY.md) | 术语 |
| 6 | [OPS.md](OPS.md) | 部署、systemd、升级、日志、故障排查 |
| 7 | [adr/](adr/) | 关键取舍 |

## 文档规则

- 约束（C）是不可变量；违反即 bug。需求（R/Q）可分期、可协商。ADR 记录为什么这样选。
- 每条 R 必须有对应的 A；每条 C 必须有验证方式；每条 ADR 必须有备选与后果。
- 不把实现写进需求，不把需求写进设计；取舍理由只放 ADR。
- “上游”指 `cuonghuunguyen/claude-code-ui`。本 fork 的 `main` 必须始终等于上游 `main`；开发在 `feat/terminal-first` 等特性分支上进行。

## 非目标

- 不抓屏、不解析 ANSI 生成聊天消息。
- 不以 SDK 聊天作为主会话区。
- 不做云托管、多用户、其他 CLI。
- MVP 不覆盖 Windows 原生；WSL/Linux 优先。

## 文档状态

| 文档 | 状态 | 下一步 |
|---|---|---|
| CONSTRAINTS | draft | 评审后 accepted |
| REQUIREMENTS | draft | 补 Q2 的内存上限数字 |
| DESIGN | draft | 随 M0 spike 更新协议细节 |
| ACCEPTANCE | draft | M0 后补实测数据 |
| ADR-0001…0010 | draft | 评审后 accepted |
