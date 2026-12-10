# ADR-0001：会话区采用终端优先，不抓屏生成语义

- 状态：draft
- 日期：2026-12-10
- 关联：C1、C2、R3、R5

## 背景

上游 `claude-code-ui` 的会话区由 Claude Agent SDK 驱动，把 SDK 消息渲染成聊天时间线。`/ship`、`/steward` 是 Claude Code **TUI 内置命令**；SDK 会话的 `system/init` 与 slash command 列表看不到它们，也没有 TUI 的输入补全、权限弹窗和交互确认。

把 PTY 字节流解析成聊天消息看起来可以“复用聊天渲染”，但 PTY 流是增量屏幕绘制指令：光标移动、擦除、重绘、颜色、alternate screen。它没有消息边界，也没有“用户消息/工具调用/权限卡”这些对象。抓屏翻译是 expect 式脚本，和 TUI 版本、主题、尺寸、i18n 强耦合。

## 决策

TUI Session 的会话区**只渲染真实终端**：

- daemon 用 tmux + PTY 运行真实 `claude`；
- 浏览器用 xterm 渲染字节流；
- 聊天时间线、composer、权限卡不作为 TUI 会话的主视图；
- 语义只来自 Transcript + Hooks（见 ADR-0003）。

## 后果

- `/shi` 补全、`/ship`/`/steward`、权限弹窗、TUI 交互全部保真。
- 会话区不再有 SDK 时间线的结构化展示；消息/工具调用改由侧栏的 Transcript 只读视图提供。
- 需要维护 PTY/tmux/终端尺寸/回放，复杂度从“解析语义”转移到“保真传输”。
- 浏览器渲染一个字符网格，通常比渲染长聊天时间线更轻。

## 备选

- **SDK 聊天**：结构化、好看，但丢掉 TUI 内置命令，直接违反目标。
- **抓屏翻译成聊天**：技术上可行，但版本耦合、不可靠，长期维护成本高。
- **服务端终端模拟器 + 前端网格**：仍然是在渲染终端，只是换位置；增加服务端 CPU 和延迟，不产生语义。
- **等 Anthropic 提供结构化 TUI 事件流**：现在没有，不能作为交付依赖。

## 证据

- TUI 中 `/shi` 出现 `/ship` 与 `/steward`；SDK 会话的 `system/init` 不含它们（归档项目的 HANDOFF 记录）。
- 上游 `docs/adr/0001-sdk-transcript-is-the-only-store.md`：SDK transcript 是唯一 store，不提供 TUI 交互层。
