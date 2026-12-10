# 验收（ACCEPTANCE）

> 状态：draft · 2026-12-10 · 关联：[REQUIREMENTS.md](REQUIREMENTS.md) A1–A6

## 0. 验收原则

- **自动化测试不启动真实 `claude`**（C11）；真实 TUI 的 `/shi`、`/ship` 只做手工验收。
- 每个验收项记录：日期、commit、环境（OS/浏览器/网络）、结果、证据路径。
- 手工验收使用**独立实例**：不同端口、独立 state dir、独立 tmux socket，避免与日常会话互相看见。
- `/ship` 会提交、推送、开 PR、长时间监视；只在一次性分支/仓库里执行，并记录副作用。

## A1 端到端（必须）

### 步骤

1. 在 WSL/Linux 主机启动 daemon（独立端口/state dir/tmux socket）。
2. 浏览器配对，打开 UI。
3. 新建 TUI Session，Working Directory 指向一个测试仓库。
4. 终端显示 Claude Code TUI；`/shi` 补全列表出现 `/ship` 与 `/steward`。按 Esc 关闭补全，**不执行**。
5. （可选，隔离环境）在一个一次性分支执行 `/ship`，确认 TUI 正常、PR 由用户身份创建；记录副作用。
6. 刷新页面：终端清屏后 Replay 最近输出，能继续输入。
7. 重启 daemon：Session 仍在列表；Attach 后 Replay 正确；`/shi` 仍可用。
8. 手机 390×844：能加载、输入、滚动；按键栏能发送 Esc/Tab/方向键/Ctrl。
9. 关闭标签再打开：Session 未被杀；重新 Attach 正常。

### 通过标准

- 步骤 4、6、7、8、9 全部通过。
- 步骤 5 若跳过，必须写明“未执行 `/ship`，原因：副作用”；A1 的“交互命令可运行”由步骤 4 的补全 + 隔离环境的 `/ship` 共同证明。

### 证据

- 桌面/手机截图或录屏。
- `tmux -L <socket> ls` 输出。
- 刷新/重启前后的日志片段（脱敏）。

## A2 语义旁路

### 步骤

1. 在 TUI 里发送一条普通 prompt，触发一次工具调用。
2. 打开 Transcript 时间线/图片条：能看到人类消息、assistant 文本、工具调用/结果、图片。
3. 触发一次权限请求：TUI 自己弹窗；网页侧栏显示 Permission Card（MVP 只读）或明确降级，不抢答。
4. Hook 故障注入：停掉/延迟 hook 端点；TUI 仍可输入，侧栏降级。
5. 代码评审：搜索屏幕解析/ANSI 正则；确认语义字段只来自 Transcript/Hooks。

### 通过标准

- 2、3、4、5 通过；没有从终端屏幕生成消息/工具卡/权限卡的代码路径。

## A3 性能

### 测量方法

- 客户端：Chromium（桌面 + 手机模拟），Playwright + CDP performance trace。
- 负载：24×80、30 fps 的合成 TUI 重绘持续 10 分钟；另加一次 8 MiB 突发。
- 采样：3 次，取中位数；记录硬件、网络 RTT、浏览器版本。
- 指标：按键到回显 p95、输出到绘制 p95、重连时间、Replay 首屏、RSS、long task。

### 通过标准

- Q1 指标达标。
- 10 分钟无持续内存增长（>10%）；慢客户端不阻塞会话。
- 会话区 p95 相比基线退化 ≤10%。

### 证据

- 测量脚本与原始数据。
- 性能 trace 文件（或摘要）。

## A4 UI 一致与 rebase

### UI

- 冻结参考版本（本 fork 基线 `8687905`）与截图矩阵：1440×900、1024×768、390×844；浅色/深色；空/有会话。
- **P0**：shell/sidebar/tabs/panels/settings 截图 diff ≤ 阈值（阈值由团队定，建议 ≤2% 像素）。
- **P1**：菜单、快捷键、响应式、空状态、错误提示按手工清单逐项通过。
- **P2**：会话区为终端，截图不参与 diff；但字体、间距、边框、header 与 shell 一致。

### Rebase

- `main` == `upstream/main`。
- `git diff upstream/main...feat/terminal-first` 只包含隔离的新模块/最小 hook。
- `npm test` 全绿；上游 e2e 关键路径通过。
- 演练一次 `git rebase upstream/main`，冲突可解，测试仍绿。

## A5 安全

- 伪造 Origin 的 WS/HTTP 请求被拒绝。
- 非 loopback 的 hook 请求被拒绝；错误 token 被拒绝；请求体超限被拒绝。
- cwd 在 allowlist 外、符号链接逃逸、`..` 路径被拒绝。
- 用户输入进入 tmux/shell 命令时被正确 quote；命令注入测试失败。
- 日志中无 token/密钥/完整用户输入。
- 前端无新增内联脚本；CSP 仍生效。

## A6 失败模式与回归

| 场景 | 预期 |
|---|---|
| tmux 未安装 | 创建失败，明确错误与安装提示；不静默降级 |
| 端口占用 | fail-fast，打印检查命令与 WSL 提示 |
| FIFO 丢失 | 自动重连一次；失败则 `exited`，元数据保留 |
| Attach 进程死亡 | 自动重连；连续失败 → `exited` |
| 死 pane 残留 | 对账记录退出码并清理 |
| Transcript 缺失 | 标题用目录名；语义面板降级；TUI 正常 |
| Hook 超时/拒绝 | 侧栏降级；TUI 正常 |
| 慢客户端 | 丢弃分块；Replay 恢复；其他客户端不受影响 |
| Shell Terminal | 上游行为回归通过；与 TUI Session 不混淆 |

## A7 多客户端与状态（手工）

### 步骤

1. 同一 Session 开两个 tab：都 Attached；在桌面 tab 发输入，手机 tab 输入不串字、不卡死。
2. 桌面 tab 120×36 挂着；手机 tab 滚动页面，TUI 尺寸不变（Resize 只从 focused tab 发）。
3. 一个 turn 结束且无订阅者：sidebar 显示 `idle`；Attach 后叠加 `attached` 徽标，基态仍 `idle`。
4. 在 TUI 内执行 `/clear`，重启 daemon，Attach：resume 的是对账后的新 transcript（metadata 不指旧对话）。

### 通过标准

- 步骤 1–4 全部通过；`tui.state` 无独立的 `attached` 值（见 DESIGN §4.2）。

## 证据模板

```text
验收项：A1
日期：YYYY-MM-DD
commit：<sha>
环境：WSL2 / Windows Chrome / Tailscale RTT __ms
结果：PASS / FAIL
证据：<录屏路径>、<截图路径>、<日志片段>
备注：是否执行了 /ship；副作用；跳过项及原因
```
