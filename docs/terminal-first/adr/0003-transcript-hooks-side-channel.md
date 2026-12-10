# ADR-0003：Transcript + Hooks 作为语义旁路

- 状态：draft
- 日期：2026-12-10
- 关联：C2、C5、C6、R5、R13

## 背景

TUI 会话区只有屏幕，没有结构化消息。侧栏仍需要标题、活动、权限提示、图片、工具调用摘要。可选的数据源：

1. Claude Code 的 JSONL Transcript；
2. Claude Code Hooks；
3. 解析终端屏幕；
4. SDK 事件（但 SDK 不跑 TUI）。

## 决策

- **Transcript（只读）** 提供消息、工具调用/结果、图片、标题。路径与解析复用上游 `transcript.ts` / `claude-catalogue.ts`。
- **Hooks（尽力而为）** 提供实时 Activity、Permission Card、Session State。通过 per-session `--settings` 注入；端点仅 loopback；失败不阻塞 TUI。
- **禁止**屏幕解析/ANSI 正则生成任何语义（C2）。
- TUI 模式下权限由 TUI 自己弹窗；网页 Permission Card MVP 只读，不抢答。

## 后果

- 语义来源是 first-party 的，不随 TUI 改版而坏。
- Transcript 有延迟，且不包含补全菜单/待处理权限；这些由 Hooks 或 TUI 自己补。
- 需要维护 hook 注入、token、超时、降级；需要处理多浏览器审批。
- 标题/图片/工具摘要可以直接复用上游读取逻辑，减少新代码。

## 备选

- **只用 Transcript**：消息够，但没有实时权限/活动。
- **只用 Hooks**：实时，但 transcript 才是完整历史；hooks 不是 store。
- **抓屏**：拒绝，见 ADR-0001。
- **SDK 事件**：需要 SDK 会话，丢掉 TUI 命令。

## 证据

- 上游 `docs/adr/0001-sdk-transcript-is-the-only-store.md`。
- 归档 Go 项目的 `internal/hooks`：SessionStart/PreToolUse 用异步 command hook；PermissionRequest 用 600s HTTP hook；其余 5s。
