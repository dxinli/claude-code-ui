# ADR-0006：新增 TUI Session mode，保留 SDK Session

- 状态：draft
- 日期：2026-12-10
- 关联：C13、R11、DESIGN §4

## 背景

上游的会话模型、协议、UI 都围绕 SDK 的 Part/Event 构建。直接替换会话引擎会牵动 `claude-engine.ts`、`session.ts`、`protocol`、`transcript/*`、`composer/*`，并让上游合并几乎不可能。

## 决策

- 新增 `mode: "sdk" | "tui"`，默认保留上游 SDK 行为。
- TUI 模式使用新的 `tui.*` 消息与 `tui-session` 模块；不改 SDK 消息语义。
- UI 在 session pane 按 `mode` 分支：TUI 挂终端，SDK 保持时间线。
- 两种模式共享 Session 列表/标签/sidebar，但运行时状态独立。
- 验收只走 TUI 模式；SDK 模式只做上游回归。

## 后果

- 上游 SDK 代码基本不动，rebase 冲突面小。
- 需要维护两条会话路径；协议/测试要覆盖模式分支。
- 可以在同一个 fork 里 A/B，回退容易。
- 不会把 SDK 的 composer/permission/usage 能力自动带给 TUI；TUI 用 TUI 自己的交互。

## 备选

- **整体替换为 TUI**：改动面大，上游合并困难。
- **独立应用**：复制 UI，维护两套壳。
- **只保留 SDK**：丢掉 `/ship`，违反目标。

## 证据

- 上游 `docs/adr/0012-engine-interface-and-capability-flags.md`：能力用 flag 表达，不在 UI 里按引擎分支；本决策沿用“模式 flag”的思路。
- 上游 `packages/daemon/src/session.ts`、`claude-engine.ts` 的耦合面。
