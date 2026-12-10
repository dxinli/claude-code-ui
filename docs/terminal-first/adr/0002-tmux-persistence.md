# ADR-0002：tmux + 一个 Attach PTY 作为持久化与输入路径

- 状态：draft
- 日期：2026-12-10
- 关联：C3、C4、R2、R6

## 背景

TUI 的状态在 `claude` 进程内。浏览器关闭、网络断开、服务重启都不能让会话丢失。上游的 Shell Terminal 用 node-pty，进程随 daemon 存活；daemon 重启会杀掉它。上游 SDK Session 能靠 transcript resume，但运行中的 turn 会丢。

本 fork 需要“服务重启后仍能 Attach 到同一个 TUI”，且多个标签/设备不能争抢终端尺寸。

## 决策

- 每个 TUI Session 由一个 **tmux 会话**承载；socket 路径固定为 `<stateDir>/tmux.sock`，不同 daemon 实例（日常与验收隔离）互不干扰。
- tmux server **惰性启动**：首次创建 Session 时拉起；daemon 退出**不杀** tmux（持久化意义所在）。
- daemon 为每个 Session 保留**一个 Attach PTY**：输入只经它写入；`window-size latest` 让 tmux 跟随它。
- 输出不走 tmux 客户端差分，而用 `pipe-pane` 把 pane 原始字节写入 FIFO，再进 RingBuffer 广播。
- 服务启动时对账：存活 tmux → 重连；死 pane → `exited`；只收养**注册表内**的 `ccui_*` 会话（其余 tmux 会话不碰）；注册表外的孤儿 `ccui_*` 按 R6 收养；7 天清理。
- MVP 平台：WSL/Linux；Windows 原生（无 tmux）不在范围。

## 后果

- 浏览器关闭、断线、服务重启后会话仍可恢复。
- 多 Attach 共享同一 PTY，尺寸只有一个来源，避免重排/错位。
- socket 绑 stateDir：多 daemon 实例共存无冲突；代价是 socket 迁移需同步 stateDir。
- 引入 tmux 依赖；需要 FIFO、capture-pane、死 pane 清理等运维细节。
- 不能直接支持 Windows 原生；后续可用 WSL Side 或 detached supervisor（需新 ADR）。
- TUI Session 的 cwd allowlist 限 Hub 本机；Side 上的目录不作为 TUI 的 cwd（明确禁用并说明）。

## 备选

- **只用 node-pty**：实现简单，但 daemon 重启即丢运行中的 TUI，不满足 R6。
- **detached supervisor**：可保活，但没有 tmux 的 attach/capture/对账语义，需要自己实现窗口与回放。
- **浏览器直接 attach tmux**：多客户端争抢尺寸，且 tmux 屏幕差分不适合 Web 回放。
- **多个 Attach PTY**：输入/尺寸多源，竞态复杂。

## 证据

- 归档 Go 项目的 tmux 契约与 Attach PTY 设计（`internal/tmux`、`internal/session`）。
- 上游 `packages/daemon/src/terminals.ts`：PTY、回放、背压、重连的现有实现思路。
