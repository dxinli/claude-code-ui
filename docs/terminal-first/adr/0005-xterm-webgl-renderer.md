# ADR-0005：终端渲染器先用 xterm 6 + WebGL，ghostty-web 做 A/B

- 状态：draft
- 日期：2026-12-10
- 关联：C8、Q1、Q3、DESIGN §13

## 背景

上游已经使用 `@xterm/xterm` 6 + `@xterm/addon-fit`（`packages/web-svelte/package.json`）。TUI 会话区可以直接复用这套集成。

候选：

- `@xterm/xterm` 6 + `@xterm/addon-webgl` 0.19；
- `ghostty-web` 0.4（Ghostty VT 解析器 WASM，xterm API 兼容）；
- `restty` 0.3（libghostty-vt + WebGPU/WebGL2，early-release）；
- `@wterm/core` 0.6（Zig WASM、DOM 行渲染，Vercel Labs experiment）。

## 决策

- **MVP 首选 xterm 6 + WebGL**：与上游同 API，迁移成本最低，成熟度最高。
- **ghostty-web 做 1 天 A/B**：同 API 替换；如果复杂文字/XTPUSHSGR 或真机性能更好，再切换。
- `restty`/`wterm` 只观察，不用于 MVP。
- 选择依据是真机指标（目标设备、字体、IME、CJK/Nerd Font），不是合成跑分。

## 后果

- MVP 风险最低；可以复用上游终端面板的初始化、选择、复制/粘贴、ResizeObserver。
- WebGL 在软件渲染/无 GPU 环境不一定更快；需要真机验证。
- 合成基准（headless Chromium、软件 GL）显示 xterm 解析吞吐高于 ghostty-web，但 ghostty-web 的 callback 是帧同步的，不能直接判定“更慢”；两者都远超 TUI 实际输出。

## 备选

- **ghostty-web 直接上**：VT 保真更好，但生态/构建仍依赖 Ghostty 补丁，实测需复现。
- **restty**：WebGPU 潜力大，但 early-release，API 可能变。
- **wterm**：DOM 行渲染对选择/可访问性友好，但 Vercel Labs experiment。
- **自研渲染器**：不在 MVP 考虑。

## 证据

- 上游依赖：`@xterm/xterm ^6.0.0`、`@xterm/addon-fit ^0.11.0`。
- 合成基准（方向性）：xterm 解析 p50 约 4.2–4.4 ms/24×80 彩色帧、8 MiB 突发约 8 MB/s；ghostty-web 约 16.7 ms/帧（帧同步）、约 2.5 MB/s。

## 结果（2026-12-12，M5 与最终评审）

- **WebGL addon 未能加入**：`@xterm/addon-webgl` 不在 lockfile；针对性的 `npm install --save-exact` 被环境的权限分类器拒绝（brief 固定依赖管理为 `npm ci` 只读）。按 brief 的“无法干净加入就保留 DOM renderer 并记录原因”，保留 **DOM renderer**。
- **DOM renderer 实测**：24×80 @ 30 fps 负载下会话区 output-to-paint p95 **20.6 ms**（预算 100 ms）；10 分钟 trace 无持续内存增长（详细数据见 `ACCEPTANCE-RESULTS.md` 的 M5 节）。因此这不是可测量的性能损失。
- **ghostty-web 的 1 天 A/B 未做**：它是可选的观察项（非 MVP 门禁）。未来在真机 GPU/字体/IME 场景再复测；届时必须重新验证 `@anthropic-ai/claude-agent-sdk` / `@pierre/diffs` 的固定版本。
