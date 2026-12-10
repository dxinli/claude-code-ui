# ADR-0007：有界缓冲、丢弃与 Replay

- 状态：draft
- 日期：2026-12-10
- 关联：C7、Q2、R2、DESIGN §8

## 背景

TUI 输出是突发的字节流；浏览器可能慢、断线或挂起。上游终端面板用 256 KiB 回放、1 MiB 暂停阈值、128 KiB 恢复阈值，并丢弃慢客户端的分块（`packages/daemon/src/terminals.ts`）。TUI Session 需要类似策略，但回放窗口更长。

## 决策

- RingBuffer 上限 **1 MiB**（可配置），按换行/ESC 边界裁剪，避免截断转义序列/代理对。
- 输出帧合并到 **≤ 256 KiB** 再 base64；客户端有界队列满时丢弃分块。
- 输入队列上限 **1 MiB**；超过返回 `input_backlog`，客户端稍后重试。
- 慢客户端不阻塞会话；下一次 Attach/重连通过 Replay 恢复。
- Resize 节流（约 50 ms），只保留最后一个尺寸。
- 服务端不持久化完整输出历史；需要更多历史时用 `capture-pane` 回填，而不是无限缓存。

## 后果

- 内存上限可预测；慢客户端不会拖垮其他客户端。
- 丢弃意味着客户端可能错过中间输出；Replay 只保证最近窗口。
- 需要测试边界裁剪、代理对、ESC 序列、慢客户端。

## 备选

- **无界队列**：实现简单，内存不可控。
- **阻塞会话等慢客户端**：一个慢客户端拖垮所有会话。
- **持久化完整输出**：需要新 store，超出 MVP；与上游 ADR 0001 的“不建数据库”冲突。

## 证据

- 上游 `terminals.ts`：`BUFFER_CHARS = 256 * 1024`、`PAUSE_BYTES = 1 MiB`、`RESUME_BYTES = 128 KiB`、`MAX_PENDING_INPUT_BYTES = 1 MiB`。
- 归档 Go 项目的 1 MiB RingBuffer 与 Replay 设计。
