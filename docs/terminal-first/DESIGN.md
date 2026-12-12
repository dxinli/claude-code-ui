# 设计（DESIGN）

> 状态：draft · 2026-12-10 · 基线：upstream `main` @ `8687905`
> 关联：[CONSTRAINTS.md](CONSTRAINTS.md)、[REQUIREMENTS.md](REQUIREMENTS.md)、[adr/](adr/)

## 1. 上下文

上游 `claude-code-ui` 的会话区由 Claude Agent SDK 驱动：`packages/daemon/src/claude-engine.ts` 把 SDK 消息转成 Part/Event，`packages/web-svelte/src/transcript/*` 渲染时间线。这个模式看不到 TUI 内置的 `/ship`、`/steward`，也没有 TUI 的补全和权限弹窗。

本设计新增一个 **TUI Session mode**：

- daemon 用 **tmux + PTY** 运行真实 `claude`；
- Web 端用 **xterm** 渲染会话区；
- 语义走 **Transcript（只读）+ Hooks（尽力而为）** 旁路；
- 上游 **SDK Session** 保持原样，作为兼容模式。

## 2. 架构

```text
Browser
  ├── UI shell（上游 Svelte：sidebar / tabs / panels / settings）
  ├── TUI pane（xterm 6；会话区）
  └── semantic panels（Transcript 时间线/图片；Hooks Activity/Permission）
        │ HTTP：sessions / fs / git / settings
        │ WS：terminal bytes；events
        ▼
Daemon（上游 Node/TS + 新模块）
  ├── TuiSessionManager ── tmux (<stateDir>/tmux.sock) ── claude TUI
  │     ├── Attach PTY（每 Session 一个）
  │     ├── pipe-pane → FIFO → RingBuffer → WS
  │     └── capture-pane → reconcile / replay
  ├── TuiHooks（per-session settings 注入 + loopback 接收 + 状态机）
  ├── Transcript reader（复用 upstream：transcript.ts / claude-catalogue.ts）
  └── Event stream（WS）
```

## 3. 组件与职责

| 组件 | 位置 | 职责 | 新增/复用 |
|---|---|---|---|
| TuiSessionManager | `packages/daemon/src/tui-session/manager.ts` | 创建/列出/重命名/重启/关闭/对账 | 新增 |
| TmuxAdapter | `packages/daemon/src/tui-session/tmux.ts` | tmux 命令封装、配置、错误映射 | 新增（参考归档 Go 项目） |
| TuiRuntime | `packages/daemon/src/tui-session/runtime.ts` | PTY、FIFO、RingBuffer、订阅者、输入/Resize | 新增，复用 `terminals.ts` 的缓冲/背压思路 |
| TuiHooks | `packages/daemon/src/tui-hooks/` | settings 生成、token、事件解析、权限/活动 | 新增（参考归档 `internal/hooks`） |
| Transcript | `packages/daemon/src/transcript.ts`、`claude-catalogue.ts` | 标题/历史/图片 | 复用 |
| Protocol | `packages/protocol/src/wire.ts` | `mode` 字段 + `tui.*` 消息 | 扩展 |
| TUI pane | `packages/web-svelte/src/tui-session/` | xterm、header、status、mobile keys | 新增 |
| Terminal view | `packages/web-svelte/src/files/terminal-panel-terminal-view.svelte` | xterm 初始化/输入/选择/IME | 抽取复用 |
| Session pane | `packages/web-svelte/src/transcript/session-pane.svelte` | 按 `mode` 分支；TUI 隐藏 composer/timeline | 最小改动 |
| UI shell | `packages/web-svelte/src/chrome/*` | sidebar / tabs / panels / settings | 不改 |
| Server routes | `packages/daemon/src/server.ts`、`dispatch.ts`、`areas.ts` | 新消息分发、hook 端点 | 最小改动 |

## 4. 会话模式与协议

### 4.1 数据模型

`SessionInfo` 增加：

```ts
mode: "sdk" | "tui";
terminalId?: string;      // TUI mode：可 Attach 的终端 id
claudeSessionId: string;  // 两种模式都有
```

`SessionListItem` 继续用上游字段；sidebar 根据 `mode` 显示徽标。

### 4.2 消息

保持上游 SDK 消息不变，新增：

```ts
// client → daemon
{ type: "tui.create", name: string, cwd: string, resume?: "new" | "last" }
{ type: "tui.attach", sessionId: string }
{ type: "tui.detach", sessionId: string }
// 复用现有 terminal.input / terminal.resize / terminal.close

// daemon → client
{ type: "tui.attach.result", sessionId, terminalId, scrollback: string }
{ type: "tui.state", sessionId, state: "running"|"needs_input"|"idle"|"exited", attached?: boolean, activity?: string }
{ type: "permission", sessionId, card: PermissionCard }
{ type: "permission.resolved", sessionId, cardId, decision: "allow"|"deny"|"timeout" }
{ type: "transcript.changed", sessionId }
```

规则：

- `tui.attach` 原子订阅：在同一把锁下注册 listener 并快照 RingBuffer；先发 `scrollback`，再流式 `terminal.output`。
- 输出用 base64；单帧 ≤ 256 KiB；输入帧 ≤ 64 KiB；每 30s ping。
- 错误码：`tmux_missing`、`port_in_use`、`cwd_not_allowed`、`session_not_found`、`resize_invalid`、`pty_write_failed`、`input_backlog`。
  `already_attached` 保留但**不再发送**：R2 允许多个 Attach，同一连接再次 Attach 只替换它自己的 listener（不制造重连失败）。
- 协议细节随 M0 spike 更新；本文件是契约的索引。

## 5. 生命周期

```text
create → running ⇄ needs_input → idle
              │                        │
              │（attached 徽标：有订阅者时不改变基态）
              └─ claude 退出 → exited → restart/resume → running
```

- **状态推导**：基态由 hooks + 进程推导——`SessionStart`/新一轮 → `running`；`PermissionRequest` → `needs_input`；`Stop`/`SubagentStop` → `idle`；进程死 → `exited`。`attached`（订阅者 > 0）只叠加徽标，不改变基态。`exited` 以 `SessionEnd` hook 为主信号（立即置位并记退出码），500ms 轮询为无 hook 数据时的安全网；状态机幂等。
- **`/clear` 漂移**：TUI 内执行 `/clear` 后 Claude Session ID 变更，metadata 过期。M1 用 30 s 轮询（仅在有 `running` 会话时）以 `claude-catalogue` 实况重对账 metadata：取被存活 CLI 持有的最新 transcript；重启时强制以 transcript 现状为准选 `--resume` 目标。
- **退出**：`pane_dead` → `capture-pane -p -e` 回填 RingBuffer（若缓冲区不足）→ 记录退出码 → 保留元数据。
- **主动关闭**（`tui.close`，A1）：只对 `running` 生效；杀 tmux、停 runtime，记录/行保留为 `exited`（已知时记退出码），可 Restart，Transcript 不动（C5）。`not_running` 表示已经退出；删除（`tui.delete`）才移除记录。
- **重启**：仅 `exited` 可重启；默认 `--resume <Claude Session ID>`（以对账后的实况为准，见上条）；“新对话”换新 Claude Session ID；重启前杀掉残留 tmux。服务重启不自动 resume 最后对话：对账完成即列在列表，用户手动 Attach。
- **对账**（启动时）：
  - tmux 存活 → 重连 + `capture-pane` 回填（重接一次 pipe-pane，旧 daemon 的 `cat` 先移除）；
  - tmux 已死 → `exited`；死 pane 墓碑 → 记退出码后清理；
  - 无元数据的 `ccui_*` → 收养（读 `pane_current_path`，生成名称；id 取 `ccui_<uuid>` 的 UUID）；
  - 超过 7 天的 `exited` → 清理；
  - 对账**不 attach、不 resume**：会话列在列表里，由操作者手动 Attach。
- **元数据**：`<stateDir>/tui-sessions.json`（0600），只存 Session ID、名称、cwd、创建时间、状态、Claude Session ID，以及 `exited` 行的退出码/退出时间；tmux 名由 Session ID 派生（`ccui_<id>`），不重复存储。M1 **不含 settings token**（hooks 在 M2），M2 以附加字段加入、版本仍为 1。Transcript 仍是消息的唯一 store。

## 6. 数据流

### 6.1 创建

1. 分配 Session ID、Claude Session ID。
2. 写 metadata（0600）。
3. 写 per-session settings（hooks）。
4. `tmux -S <stateDir>/tmux.sock -f <conf> new-session -d -s ccui_<id> -c <cwd> -x 120 -y 36 '<cmd>'`。
5. 建 FIFO（0600），`pipe-pane -o 'exec cat > <fifo>'`。
6. 启动 Attach PTY（最后一次 size），`attach-session`。
7. 订阅者从 PTY/FIFO 读取；Web 端 `tui.attach` 拿 `terminalId`。

### 6.2 Attach

1. 客户端发 `tui.attach`。
2. daemon 注册 listener + 快照 RingBuffer，返回 `scrollback`。
3. 后续 `terminal.output` 流式发送；客户端 xterm 先 `reset()` 再写入。
4. 客户端发 `terminal.input` / `terminal.resize`；daemon 串行写 Attach PTY / `Setsize`。
5. `tui.detach` 或 WS 关闭 → 注销 listener；Session 保持运行。

### 6.3 退出与重连

1. 轮询 `pane_dead` / `has-session`（500ms）。
2. 退出 → `capture-pane` 回填 → `tui.state=exited`。
3. FIFO 丢失或 Attach 进程死亡 → 重连一次；连续失败 → `exited`。
4. 客户端断线 → 退避重连（≤30s），先清屏再 Replay。

## 7. tmux 契约

Socket：`<stateDir>/tmux.sock`（私有；惰性启动；daemon 退出不杀 tmux；对账只认注册表内的会话名）。配置文件：`<configDir>/tmux.conf`。

Server options：

```tmux
set -s terminal-overrides ",xterm-256color:smcup@:rmcup@"
set -g history-limit 10000
set -g default-terminal "xterm-256color"
set -g focus-events on
```

Session options（`new-session` 后立即设置）：

```tmux
set -g status off
set -g mouse off
set -g remain-on-exit on
set -g focus-events on
set -g window-size latest
```

命令表：

| 用途 | 命令 |
|---|---|
| 创建 | `tmux -S <stateDir>/tmux.sock -f <conf> new-session -d -s ccui_<id> -c <cwd> -x 120 -y 36 <cmd>` |
| 存在 | `tmux -S <stateDir>/tmux.sock has-session -t ccui_<id>` |
| 附着 | `tmux -S <stateDir>/tmux.sock attach-session -t ccui_<id>`（在 PTY 下） |
| 管道 | `tmux -S <stateDir>/tmux.sock pipe-pane -t ccui_<id> -o 'exec cat > <fifo>'` |
| 取消管道 | `tmux -S <stateDir>/tmux.sock pipe-pane -t ccui_<id>` |
| 是否死亡 | `tmux -S <stateDir>/tmux.sock display-message -t ccui_<id> -p '#{window_width} #{window_height} #{pane_dead} #{pane_dead_status} #{pane_current_path}'` |
| 列表 | `tmux -S <stateDir>/tmux.sock list-sessions -F '#{session_name}'` |
| 截图 | `tmux -S <stateDir>/tmux.sock capture-pane -t ccui_<id> -p -e` |
| 杀死 | `tmux -S <stateDir>/tmux.sock kill-session -t ccui_<id>` |

启动命令（参数必须正确引用）：

```text
unset PATH; exec "$SHELL" -lic 'cd <cwd> && exec <claude> --session-id <ClaudeSessionID>'
```

重启时用 `--resume <ClaudeSessionID>` 或新的 `--session-id`。所有参数经统一的 shell quote 函数；禁止字符串拼接。

## 8. PTY、RingBuffer 与背压

- **一个 Session 一个 Attach PTY**；输入串行化；Resize 只改该 PTY（`window-size latest`）。
- `pipe-pane` 把 pane 原始字节写入 FIFO；daemon 读 FIFO，追加到 RingBuffer，广播给订阅者。
- **RingBuffer 上限 1 MiB**（可配置）；按换行/ESC 边界裁剪，避免截断转义序列或代理对。
- **输出帧**合并到 ≤ 256 KiB 再 base64；慢客户端的有界队列满时丢弃分块；下次 Replay 恢复。
- **输入队列**上限 1 MiB；超过返回 `input_backlog`，客户端稍后重试。
- **订阅者**：多个 Attach 共享同一 PTY 输出；不复制 PTY。
- **Shell Terminal** 继续用上游 `terminals.ts`，不改它的 owner/limit 语义。

## 9. Transcript 旁路

- 路径：`~/.claude/projects/<encoded-cwd>/<claudeSessionId>.jsonl`。
- 复用 `packages/daemon/src/transcript.ts` 与 `claude-catalogue.ts`；只读。
- 提取：人类 prompt、assistant text、tool call/result、图片块。
- 分页/缓存；文件 mtime 变化 → `transcript.changed`；前端按需刷新。
- 标题：首条人类 prompt（截断）；找不到 → 上游规则/目录名。
- 不写、不迁移、不删除。

## 10. Hooks 旁路

### 10.1 注入

每个 TUI Session 生成 `<stateDir>/settings/<id>.json`，通过 `claude --settings <path>` 合并：

- `SessionStart`、`PreToolUse`：**异步 command hook**（HTTP hook 不支持 SessionStart；且不能阻塞 TUI）。
- `PermissionRequest`：HTTP hook，`timeout: 5`，卡片纯展示；让 claude 尽快自己弹窗（交互保真是核心价值）。网页审批留作开放问题 10/11。
- `UserPromptSubmit`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`SubagentStop`：HTTP hook，`timeout: 5`。
- `SessionEnd`：HTTP hook，`timeout: 1`。
- 端点：`POST /api/hooks/<sessionId>/<token>`，仅 loopback；token 权限 0600。

### 10.2 事件映射

| Hook Event | 用途 |
|---|---|
| `SessionStart` | Session 进入 running；记录 cwd/模型 |
| `PreToolUse` | Activity=running；工具名/输入摘要 |
| `PermissionRequest` | 生成 Permission Card；等待网页或 TUI |
| `UserPromptSubmit` | 记录 prompt；触发 `transcript.changed` |
| `PostToolUse` / `PostToolUseFailure` | Activity；工具结果摘要；失败标记 |
| `Stop` / `SubagentStop` | Activity=idle；turn 结束 |
| `SessionEnd` | Session 退出；清理状态 |
| `Notification` | `notification_type=idle_prompt` → `idle`（CLI 停在提示符）；其它类型不改状态 |
| `SessionEnd` reason `clear`/`resume` | **不退出**：更新 Claude Session ID，等待随后的 `SessionStart`（source `clear`/`resume`） |

一个从未跑过回合的 TUI 会话，只有 `Notification(idle_prompt)` 能说明它在等输入——`Stop` 只在一轮结束后出现，所以缺了它，新建的会话会在侧栏一直显示 running。老版本 CLI 不发这个 hook 时，manager 用 10 s 兜底（`idleAfterMs`）。

M2 的补充（实现事实，不改变上述契约）：

- `SubagentStop` 映射为 `idle`（DESIGN §5）：子代理常在主 turn 继续时停止，侧栏可能短暂显示 `idle`，下一个主线程事件立即回到 `running`。
- Permission Card 的 TTL 为 5 s（与 `PermissionRequest` HTTP hook 的 `timeout` 一致）：到期以 `timeout` 关闭卡片，但 `needs_input` 保留（TUI 的对话框可能仍开着）。网页从不抢答。
- CLI 的 `PermissionDenied` hook（SDK `HOOK_EVENTS` 已包含）在 TUI 拒绝后把打开的卡片以 `deny` 关闭并回到 `running`；`PostToolUseFailure` 是“工具运行失败”，**不**映射为 deny（它按 allow/运行结果处理）。若旧版 CLI 不发送 `PermissionDenied`，卡片只能等 5 s TTL 以 `timeout` 关闭——这是文档化的降级路径。
- `/clear` 的 `SessionEnd reason=clear` 是 Claude Session ID 切换信号，不是 pane 退出；`SessionStart source=clear` 立即接管新 id/transcript，标题先回到目录名，新对话的第一条 prompt 再覆盖。

### 10.3 降级

- Hook 超时/失败/未授权：只更新侧栏为“未知/降级”，不阻塞 TUI。
- TUI 模式下权限由 TUI 自己弹窗；网页 Permission Card MVP **只读**，不抢答。
- 没有 hooks 时：Activity 由 PTY 输出/Transcript mtime 粗粒度推导；不显示 Permission Card。

## 11. UI

- **会话区**：xterm 6 + `@xterm/addon-fit`；WebGL addon 可选；字体/主题沿用上游 terminal 设置。
- **Header**：名称、cwd、mode 徽标、连接状态、restart/close。
- **Mobile**：Esc/Tab/方向键/Ctrl 屏幕按键栏；IME；触摸滚动；粘贴。
- **Sidebar/tabs**：`mode` 徽标；状态来自 hooks/transcript；多 Session 独立。
- **Composer/timeline/permission shelf**：TUI mode 隐藏；SDK mode 保持上游。
- **图片条**：Transcript 只读。
- **Parity**：P0/P1/P2 见 REQUIREMENTS R8。
- 复用 `terminal-panel-terminal-view.svelte` 的 xterm 初始化、选择、复制/粘贴、`ResizeObserver` 逻辑；抽成共享 `terminal-view`，避免复制两份。

## 12. 失败模式与恢复

| 失败 | 行为 |
|---|---|
| tmux 未安装 | 启动/创建返回 `tmux_missing`，页面给出安装提示；不降级到无保活 |
| FIFO 丢失 | 重连一次；失败则 `exited`；保留元数据 |
| Attach 进程死亡 | 重新 attach；连续失败 → `exited` |
| 服务重启 | 对账；存活 tmux 重连；死 pane 标 exited；孤儿收养 |
| Transcript 缺失 | 标题用目录名；语义面板降级；不影响 TUI |
| Hook 未授权/超时 | 侧栏降级；TUI 不受影响 |
| 端口占用 | fail-fast，打印平台检查命令与 WSL 镜像网络提示 |
| 死 pane 残留 | `remain-on-exit` 留下墓碑；对账时记录退出码并 kill |
| Worktree 被删除 | 拒绝创建/Attach，返回 `cwd_not_allowed` |
| PTY 写入 EAGAIN | 输入队列重试；超过上限返回 `input_backlog` |
| 慢客户端 | 丢弃分块；下次 Replay 恢复 |
| Resize 风暴 | 合并/节流（例如 50ms）；只保留最后一个 size |
| 双 tab 同 Session 输入 | 后端照收（tmux 语义）；前端只从 focused tab 发送 |
| 手机 tab 抢桌面尺寸 | Resize 只从 focused tab 发送；last-writer-wins + 50ms 节流 |
| `/clear` 后 metadata 漂移 | 以 Transcript 实况重对账；重启以 transcript 为准选 resume 目标 |

## 13. 性能

- TUI mode 不渲染 timeline/composer；会话区只有一个字符网格，DOM/事件量远低于 SDK 时间线。
- 渲染器：**xterm 6 + WebGL** 首选；`ghostty-web` 做 1 天 A/B；`restty`/`@wterm/core` 观察，不用于 MVP。
- 合成基准（headless Chromium，软件 GL，方向性）：xterm 解析 p50 约 4.2–4.4 ms/24×80 彩色帧，8 MiB 突发约 8 MB/s；ghostty-web 约 16.7 ms/帧（帧同步），约 2.5 MB/s。两者都远超 TUI 实际输出；真机需复测。
- 预算与测量见 Q1/Q2；回归门禁：会话区 p95 退化 >10% 阻止合并；流式期间无 >50ms long task。

## 14. 安全

- **认证**：token → HttpOnly cookie；Origin 必须等于请求主机；WS 同样校验。
- **Hooks**：仅 loopback；per-session token 0600；拒绝非 loopback/错误 token；请求体大小限制。
- **路径**：cwd 必须在 allowlist roots 内；realpath 校验；拒绝符号链接逃逸。
- **命令**：`claude` 路径来自配置/解析；所有 tmux/shell 参数统一 quote；禁止拼接用户输入。
- **前端**：Transcript/Markdown 走上游 sanitize；ANSI 由 xterm 处理；不把终端文本插入 DOM。
- **日志**：token/密钥/用户输入脱敏；不记录完整命令。
- **CSP**：沿用上游；不新增内联脚本。

## 15. 测试

- **Unit**：TmuxAdapter（fake runner）、RingBuffer 裁剪/边界、hooks parser/settings、状态机、quote。
- **Integration**：fake PTY/tmux + 协议帧；Attach 原子性；Replay；慢客户端。
- **E2E**：不启动真实 `claude`；TUI 路径用 fake TUI 输出；`/shi` 只做手工。
- **Perf**：合成输出 + 真机手工；记录硬件/网络。
- **上游回归**：上游测试全绿；新测试带 `docs/testing.md` 的 tag。

## 16. 上游集成与 rebase

- `main` 永远等于 `upstream/main`；开发在 `feat/terminal-first`。
- 新代码放新目录；上游文件只做最小 hook：
  - `packages/protocol/src/wire.ts`：加 `mode` / `tui.*`；
  - `packages/daemon/src/server.ts` / `dispatch.ts` / `areas.ts`：注册新 area/route；
  - `packages/web-svelte/src/transcript/session-pane.svelte`：按 mode 分支；
  - 其他尽量不动。
- 每月 `git fetch upstream && git rebase upstream/main`；冲突优先保留上游，重新应用本地改动。
- 本地文档不放进上游 `docs/site`；放 `docs/terminal-first/`。
- TUI Session 的 cwd allowlist 限 Hub 本机；Side 上的目录在 UI 中禁用并说明（MVP Hub-only；Side 场景留 M5 后评估）。

## 17. 里程碑

| 里程碑 | 出口 |
|---|---|
| M0 | 单 Session、xterm、输入/Resize、Replay、`/shi` |
| M1 | tmux 持久化、重连、服务重启对账 |
| M2 | Transcript 时间线/图片、Hooks 权限/活动 |
| M3 | 多 Session/tabs、手机按键栏、Shell Terminal 回归 |
| M4 | 上游壳对齐（P0/P1） |
| M5 | 性能/安全/运维硬化 |

## 18. 开放问题

见 [REQUIREMENTS.md §9](REQUIREMENTS.md#9-开放问题)。
