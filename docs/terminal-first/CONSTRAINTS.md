# 约束（CONSTRAINTS）

> 状态：draft · 2026-12-10 · 变更需 ADR

约束是**不可变量**：任何里程碑、任何实现都必须成立。违反约束视为 bug，不是“以后优化”。
需求（R/Q）可以分期、可以协商；约束不可以。

每条约束必须写明：约束本身、为什么、怎么验证、例外流程。

---

## C1 会话区必须是真实 TUI 终端

- **约束**：TUI Session 的会话区只渲染 PTY 字节流；不得用 SDK timeline、composer 或聊天卡片作为主视图。
- **为什么**：`/ship`、`/steward`、`/shi` 补全、权限弹窗、交互确认只存在于 TUI；SDK 会话看不到它们。
- **验证**：M0 手工验收（输入 `/shi` 出现补全）；代码评审禁止 TUI mode 挂 timeline；E2E 断言 TUI mode 的会话区是终端。
- **例外**：无。变更需新 ADR。

## C2 禁止抓屏生成语义

- **约束**：消息、工具调用、权限卡、Activity 只能来自 Transcript 与 Hooks。不得解析终端屏幕、ANSI 文本、光标位置或 TUI 布局来生成语义。
- **为什么**：TUI 是增量重绘，同一位置会反复擦除/重画；抓屏与版本、主题、尺寸、i18n 强耦合，是长期维护负担，且无法保证正确。
- **验证**：代码搜索（屏幕解析/ANSI 正则）；评审检查每个语义字段的数据源；测试只 mock Transcript/Hooks，不 mock 屏幕。
- **例外**：无。

## C3 PTY + tmux 是唯一输入与持久化路径

- **约束**：一个 TUI Session 拥有一个 Attach PTY；键盘输入只经该 PTY 写入；tmux 是 Session 的宿主，服务重启后通过 tmux 重新 Attach。
- **为什么**：TUI 状态在进程内；tmux 提供跨浏览器/跨服务重启的保活；单一输入源避免多客户端竞态。
- tmux server 生命周期：socket 固定为 `<stateDir>/tmux.sock`（多 daemon 实例隔离）；惰性启动；daemon 退出不杀 tmux；对账只认注册表内的会话名。
- **验证**：断线、刷新、服务重启验收；代码评审确认没有第二条输入路径；输入串行化测试。
- **例外**：Windows 原生（无 tmux）不在 MVP；如支持需 ADR。

## C4 Terminal Size 只有一个来源

- **约束**：只有 Attach PTY 的尺寸生效；多客户端时以最新一次 Resize 为准；不得直接 `resize-window` 或让 tmux 跟随多个客户端。
- **为什么**：多个 size 来源会让 TUI 反复重排、错位，甚至丢内容。
- **验证**：多 tab、手机/桌面切换测试；Resize 风暴测试；代码评审只允许一条 Resize 路径。
- **例外**：无。

## C5 Transcript 只读

- **约束**：不得改写、删除、迁移或重新生成 Claude Code 的 JSONL Transcript；只读取。
- **为什么**：上游 ADR 0001 把 SDK transcript 作为唯一 store；写入会破坏 resume、审计和上游兼容。
- **验证**：代码路径只读；文件权限/mtime 检查；测试使用只读 fixture。
- **例外**：无。

## C6 Hooks 不得阻塞 TUI

- **约束**：Hook 回调必须有超时；失败、超时、未授权只降级侧栏状态，不得阻塞输入/输出或让 TUI 卡住。
- **为什么**：Web 侧故障不能影响真实 TUI 的交互。
- **验证**：故障注入（超时、500、拒绝连接）；TUI 仍可输入；超时测试。
- **例外**：无。

## C7 有界缓冲与背压

- **约束**：RingBuffer、输出帧、输入队列都有上限；慢客户端丢弃分块并靠 Replay 恢复；不得无限增长或阻塞会话。
- **为什么**：TUI 输出可能突发；无界队列会吃内存并拖垮所有客户端。
- **验证**：慢客户端压测；内存上限测试；RingBuffer 边界裁剪测试（不截断转义序列/代理对）。
- **例外**：无。

## C8 终端兼容性

- **约束**：`TERM=xterm-256color`；Unicode/CJK、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback、focus events 必须正确。
- **为什么**：TUI 保真是本 fork 的核心价值；缺一项都会让 `/ship` 等交互不可用。
- **验证**：手工清单 + 截图/录屏；`/shi` 补全；CJK/emoji/宽字符；鼠标 TUI（如 vim/tmux）；手机按键栏。
- **例外**：无。

## C9 安全

- **约束**：token/cookie/Origin 校验；hook 端点仅 loopback；per-session token 权限 0600；路径 allowlist；shell 参数正确引用；日志脱敏；CSP。
- **为什么**：本地服务仍可能被同网段或恶意浏览器页面攻击；hook 是新的写入口。
- **验证**：安全测试（伪造 Origin、跨站 WS、路径穿越、命令注入、日志扫描）；评审 checklist。
- **例外**：无。

## C10 上游边界

- **约束**：不改变上游公共行为；新代码隔离在 `tui-session`/`tui-hooks` 模块与新 protocol 消息；上游文件只做最小 hook；`main` 始终等于上游，开发在特性分支；每月 rebase 一次。
- **为什么**：保持 fork 可合并、可升级；上游每周发版，硬分叉会腐烂。
- **验证**：`git diff upstream/main...feat/terminal-first` 范围；rebase 演练；上游测试全绿。
- **例外**：需要修改上游公共行为时，先写 ADR 并评估 rebase 成本。

## C11 测试边界

- **约束**：自动化测试不启动真实 `claude`；用 fake PTY/tmux 与 fixture；真实 TUI 的 `/shi`、`/ship` 只做手工验收。
- **为什么**：真实 Claude 启动慢、有副作用、依赖登录；CI 不可重复。
- **验证**：CI 不调用真实 `claude`；手工验收清单；测试标记符合上游 `docs/testing.md`。
- **例外**：无。

## C12 平台范围

- **约束**：MVP 只支持 WSL/Linux（tmux 可用）；Windows 原生不在 MVP；macOS 作为可选后续。
- **为什么**：tmux 是持久化与单一输入路径的基础；Windows 原生没有 tmux。
- **验证**：平台矩阵；WSL/Linux 验收；启动时检测 tmux 并给出明确错误。
- **例外**：支持 Windows 需 ADR（可能走 WSL Side 或 detached supervisor）。

## C13 不以 SDK 聊天替代 TUI

- **约束**：SDK Session 可以保留为兼容模式，但不得作为 TUI Session 的主视图或验收路径；TUI 模式不得回退到 timeline。
- **为什么**：SDK 模式看不到 TUI 内置命令；把两者混在一起会让验收标准失真。
- **验证**：验收只走 TUI mode；代码评审禁止 TUI mode 渲染 composer/timeline；模式徽标可区分。
- **例外**：无。
