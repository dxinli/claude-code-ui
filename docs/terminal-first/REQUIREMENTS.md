# 需求（REQUIREMENTS）

> 状态：draft · 2026-12-10 · 基线：upstream `main` @ `8687905`
> 关联：[CONSTRAINTS.md](CONSTRAINTS.md)、[DESIGN.md](DESIGN.md)、[ACCEPTANCE.md](ACCEPTANCE.md)

## 1. 目标

让一名操作者通过 Windows/手机浏览器、经 Tailscale，在 WSL/Linux 主机上使用**真正的 Claude Code TUI**，包括 `/ship`、`/steward` 这类 TUI 内置交互命令；同时保留上游 `claude-code-ui` 的会话管理、面板和视觉壳。

## 2. 非目标

- 不把终端屏幕解析成聊天消息、工具卡片或权限卡。
- 不以 SDK 聊天作为主会话区；SDK 模式只作为上游兼容保留。
- 不做云托管、多用户、多主机、其他 CLI。
- 不新增上游之外的文件编辑、搜索、通知能力。
- MVP 不覆盖 Windows 原生（无 tmux）。

## 3. 用户与环境

- 一名操作者；单机。
- 主机：WSL2/Linux（仅 Hub 本机）；Node 22+；tmux 可用；Claude Code 已登录。TUI Session 的 cwd 限本机；Side 上的目录不作为 TUI 的 cwd（见 R15）。
- 客户端：Windows 浏览器、手机浏览器；经 Tailscale 访问。
- 服务：本 fork 的 daemon（沿用上游 Node/TS），单进程。

## 4. 术语

见 [GLOSSARY.md](GLOSSARY.md) 与上游 `CONTEXT.md`。关键术语：
TUI Session、SDK Session、Attach PTY、Live Output、Replay、Terminal Size、Transcript、Hook Event、Activity、Semantic Side Channel、Permission Card。

## 5. 功能需求

### R1 TUI Session 生命周期

操作者可以创建、列出、重命名、重启、关闭 TUI Session；Session 有稳定的 Session ID、Working Directory、Claude Session ID、名称、状态。
- 验收：A1。
- 约束：C3、C4。

### R2 Attach / Replay / 重连

Attach 后先收到 Replay，再收到实时输出；断线后指数退避重连（上限 30s），清屏后重新 Replay；同一 Session 允许多个 Attach。
- 验收：A1、A6。
- 约束：C7。

### R3 TUI 保真与交互命令

Attach 后看到真实 Claude Code TUI：颜色、Unicode/CJK、光标、滚屏、鼠标、alternate screen 正确。输入 `/shi` 时补全列表出现 `/ship` 与 `/steward`；选择并执行 `/ship` 后 TUI 正常运行。
- 验收：A1。
- 约束：C1、C8。

### R4 输入

键盘、IME、粘贴、鼠标事件到达 TUI；手机提供 Esc/Tab/方向键/Ctrl 的屏幕按键栏；Ctrl+C 有选区时复制、无选区时中断。
- 验收：A1、A3。
- 约束：C8。

### R5 语义旁路

- **Transcript**：只读读取消息、工具调用、结果、图片；提供时间线/图片条 API。
- **Hooks**：接收 `SessionStart`、`PreToolUse`、`PermissionRequest`、`UserPromptSubmit`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`SubagentStop`、`SessionEnd` 等事件；驱动 Activity、Permission Card、Session State。
- **禁止**解析终端屏幕生成上述语义。
- 验收：A2。
- 约束：C2、C5、C6。

### R6 持久化与恢复

Session 由 tmux 保活；服务重启后能重新 Attach。启动时对账：
- tmux 存活 → 重连 + `capture-pane` 回填 Replay；
- tmux 已死 → `exited`；
- 无元数据的 `cms_*` 会话 → 收养；
- 超过 7 天的 `exited` → 清理。
- 验收：A1、A6。
- 约束：C3。

### R7 Shell Terminal

上游的 Shell Terminal（纯 shell，不是 Session）保持原行为：独立 tmux 会话、Replay、输入/Resize、关闭；不与 TUI Session 混淆。
- 验收：A6（回归）。
- 约束：C3。

### R8 UI 壳一致

除会话区外，沿用上游 `packages/web-svelte` 的壳：sidebar、tabs、panels、settings、palette、context menus、responsive。
- **P0**：布局/视觉一致（截图 diff）。
- **P1**：交互一致（手工清单）。
- **P2**：会话区为终端，明确例外。
- 验收：A4。
- 约束：C1、C10。

### R9 安全

token/cookie/Origin 校验；hook 端点仅 loopback；per-session token 0600；路径 allowlist；shell 参数正确引用；日志脱敏；CSP。
- 验收：A5。
- 约束：C9。

### R10 运维

端口冲突 fail-fast；配置 0600；systemd user unit + linger；结构化日志；升级；`claude` 版本显示/更新（沿用上游）。
- 验收：A5、A6。

### R11 模式共存

保留上游 SDK Session 的行为；新增 TUI Session 模式；列表/标签显示模式徽标；两种模式不共享运行时状态。
- 验收：A1、A4。
- 约束：C10、C13。

### R12 多 Session / 标签

多个 TUI Session 可同时运行、切换、分屏；各自独立 PTY、独立 Terminal Size；关闭标签不杀进程（可重新 Attach）。
- 验收：A1、A3。
- 约束：C4。

### R13 标题、状态与注意力

Session 标题来自 Transcript（首条人类 prompt 或上游规则）；状态来自 hooks + PTY 退出。状态基态为 `running` / `needs_input` / `idle` / `exited`，与上游语义一致；`attached`（有订阅者）只叠加徽标，不改变基态。`exited` 由 `SessionEnd` hook 优先触发，500ms 轮询为安全网；状态机幂等。`needs_input → exited` 时对应的 Permission Card 一并关闭。
- 验收：A2、A7。
- 约束：C2、C5、C6。

### R14 图片与附件

TUI 支持粘贴/拖拽图片；图片条从 Transcript 读取人类 prompt 中的图片；上传接口沿用上游。
- 验收：A2。
- 约束：C5、C9。

### R15 统一会话列表与模式操作

TUI Session 与 SDK Session 合并在同一列表展示；合并只在协议出口进行，上游 `listSessions()` 保持纯 SDK 语义。TUI 行不适用 idle close。Rewind、模型芯片、分享在 TUI 行隐藏；rename/close/restart 可用；删除 = 杀 tmux + 清 metadata，不动 Transcript（C5）。TUI 的 cwd allowlist 限 Hub 本机；Side 上的目录在 UI 中禁用并说明。
- 验收：A4、A7。
- 约束：C5、C10、C12。

### R16 默认模式

新建 Session 默认 TUI 模式；SDK 模式在新建对话框中显式选择；不做按目录记忆上次模式。
- 验收：A1、A4。
- 约束：C1、C13。

## 6. 质量属性

### Q1 延迟

局域网/Tailscale 典型 RTT 下：
- 按键到回显 p95 ≤ 50 ms；
- 输出到绘制 p95 ≤ 100 ms；
- 断线重连 ≤ 2 s；
- Replay 首屏 ≤ 500 ms。

### Q2 吞吐与内存

24×80、30 fps 重绘持续 10 分钟：无丢帧、无持续内存增长（>10%）；单 Session RSS 上限待 M0 实测后填入；服务整体上限待定。

### Q3 保真

`/shi` 补全；颜色、Unicode/CJK、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback 正确；TUI 不因 Web 层 Resize 抖动。

### Q4 手机

390×844 下无横向溢出；按键栏可用；IME 可用；触摸滚动与选择可用。

### Q5 可靠性

服务重启后 tmux 中的 Session 仍可 Attach；慢客户端不阻塞会话；FIFO/Attach 丢失可恢复；端口冲突有明确错误。

### Q6 安全

见 C9；无 secrets 进入日志/前端；伪造 hook 请求被拒绝；路径穿越与命令注入被阻止。

### Q7 可维护性

新代码隔离在 `tui-session`/`tui-hooks` 模块与新 protocol 消息；上游文件最小改动；每月 rebase 一次；`main` 始终等于上游。

### Q8 可观测性

结构化日志：session id、state transitions、attach/detach、reconnect、hook 拒绝、PTY 退出码；perf 指标可按 Session 聚合。

## 7. 验收

| ID | 场景 | 证据 |
|---|---|---|
| A1 | 端到端：创建 → Attach → `/shi` → `/ship` → 刷新 → 重启 → 手机 | 录屏/截图 + 手工清单 |
| A2 | 语义旁路：Transcript 时间线/图片、Hooks 权限/活动，无抓屏 | 截图 + 代码评审 |
| A3 | 性能：Q1/Q2 指标 | 测量脚本 + 3 次中位数 |
| A4 | UI 一致与 rebase：P0/P1 + 上游测试 + rebase 演练 | 截图 diff + CI |
| A5 | 安全：伪造 Origin/hook、路径穿越、命令注入 | 测试输出 + 评审 |
| A6 | 失败模式与回归：tmux 缺失、FIFO 丢失、端口冲突、Shell Terminal | 故障注入记录 |
| A7 | 多客户端与状态：双 tab 输入不串、手机不抢尺寸、idle 基态、/clear 后重启 resume 目标 | 录屏 + 手工清单 |

详见 [ACCEPTANCE.md](ACCEPTANCE.md)。

## 8. 里程碑

| 里程碑 | 内容 | 出口 |
|---|---|---|
| M0 | 单 Session、xterm、输入/Resize、Replay、`/shi` | A1 的最小路径 |
| M1 | tmux 持久化、重连、服务重启对账 | Q5 |
| M2 | Transcript 时间线/图片、Hooks 权限/活动；TUI 内 `/clear` 后重启的 resume 目标对账 | A2、A7 |
| M3 | 多 Session/tabs、手机按键栏、Shell Terminal 回归 | R12、Q4 |
| M4 | 上游壳对齐（P0/P1） | A4 |
| M5 | 性能/安全/运维硬化 | Q1/Q2/Q6 |

**顺序不可倒置**：M0 先证明 TUI 路径；M4 的 UI 壳最后做。

## 9. 开放问题

已结算（2026-12-11 盘问）：1 → 默认 TUI、SDK 显式选择（R16）；2 → focused tab 输入与 Resize，last-writer-wins + 50ms 节流（R15、A7）；4 → 服务重启不自动 resume，对账后列在列表、手动 Attach；5 → Permission Card MVP 只读、超时 5s，网页审批待实测再议（DESIGN §10）；8 → Hub-only，Side 与 Windows 原生留 M5 后评估；9 → Replay 定 1 MiB 可配置（ADR-0007）。

仍开放：

1. Session 标题来源：首条 prompt、Transcript 标题，还是上游规则？
6. Model/Effort/Mode 芯片 TUI 行已隐藏（R15）；是否转发 `/model` 等 TUI 命令留待实测。
10. Permission Card 网页审批的触发条件：TUI 弹窗在手机端难操作时再议。
11. PermissionRequest 网页审批（若启用）时多个浏览器同时审批的生效规则。
