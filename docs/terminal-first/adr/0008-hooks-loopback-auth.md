# ADR-0008：Hooks 仅 loopback、按 Session 发 token、永不阻塞 TUI

- 状态：draft
- 日期：2026-12-10
- 关联：C6、C9、R5、R9

## 背景

TUI 会话的 Activity/Permission 需要 Claude Code 的 Hook 事件。Hook 是新的外部写入口：如果暴露到非 loopback，或没有 token，同网段/恶意页面可以伪造权限/状态。

同时，Hook 不能阻塞 TUI：SessionStart/PreToolUse 的同步等待会让 TUI 卡住。

## 决策

- 每个 TUI Session 生成独立 settings，通过 `claude --settings <path>` 合并。
- Hook 端点：`POST /api/hooks/<sessionId>/<token>`；**仅 loopback**；token 权限 0600；请求体大小限制。
- `SessionStart`、`PreToolUse` 用**异步 command hook**（HTTP hook 不支持 SessionStart；且不能阻塞）。
- `PermissionRequest` 用 HTTP hook，`timeout: 5`，卡片纯展示、让 claude 尽快自己弹窗（2026-12-11 盘问修正，原 600s 会让 TUI 干等网页）；`UserPromptSubmit`/`PostToolUse`/`PostToolUseFailure`/`Stop`/`SubagentStop` 用 5s；`SessionEnd` 用 1s。
- Hook 超时/失败/未授权：只更新侧栏降级状态；TUI 不受影响。
- TUI 模式下权限由 TUI 自己弹窗；网页 Permission Card MVP 只读，不抢答。

## 后果

- TUI 的交互不会被 Web 侧故障阻塞。
- 需要维护 token 生命周期、settings 生成、事件解析、降级逻辑。
- 多浏览器同时审批的语义需要后续定义；MVP 不抢答，避免竞态。

## 备选

- **全部 HTTP hook**：SessionStart 不支持，且可能阻塞。
- **不做 hooks**：没有实时 Activity/Permission；只能靠 transcript mtime 粗推。
- **网页抢答权限**：多客户端竞态；TUI 自己已经在弹窗，MVP 不做。
- **Hook 暴露到 Tailscale 网段**：安全面变大；不采用。

## 证据

- 归档 Go 项目的 `internal/hooks`：SessionStart/PreToolUse 异步 command hook；PermissionRequest 600s HTTP；其余 5s；token 在路径中；仅 loopback。
- 上游 `inline-claude.ts` 对 `disableAllHooks`/`PreToolUse` 的处理，说明 hook 会参与权限决策，必须谨慎。
- 2026-12-11 探针（CLI 2.1.285 与 2.1.345，独立 `CLAUDE_CONFIG_DIR`/cwd）：
  - `--settings` 与 user/project/local 的 hooks 合并，不替换；本 fork 的注入是附加的。
  - HTTP hooks 不支持 `SessionStart`（2.1.345 debug 明确跳过）；`SessionStart`/`PreToolUse` 用异步 command hook，不阻塞 turn。
  - `PreToolUse`/`PermissionRequest`/`PostToolUse`/`PostToolUseFailure`/`Stop`/`SubagentStop`/`SessionEnd` 的 HTTP hooks 可用；请求无 `Origin`、无 auth header。
  - `timeout` 单位为秒且被强制（`timeout: 1` 约 1 s 放行）；`async: true` 不阻塞。
  - `--settings` 只在 CLI 启动时读取一次，不热更新；daemon 换端口后运行中的 pane 需重启才用新 URL。
  - 每个 payload 都带 `session_id` 与 `transcript_path`；`PermissionRequest` 没有 `tool_use_id`（卡片 id 自生成）。
  - **`/clear` 先发旧 id 的 `SessionEnd reason=clear`，再以新 `session_id` 发 `SessionStart source=clear`**；`clear`/`resume` 不得把 TUI Session 标成 exited，只更新 Claude Session ID。真实退出为 `prompt_input_exit`/`logout`/`other`，500 ms `pane_dead` 轮询仍是安全网。

