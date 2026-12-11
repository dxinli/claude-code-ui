# Acceptance results — M4 upstream shell parity and rebase rehearsal

- **Date:** 2026-12-11 (local; the full suite finished just after local midnight, 2026-12-12)
- **Code under test:** `f2734ba8` (`feat/terminal-first`, merge of M3) on `GH-9-m4-parity`. No product code changed in this milestone; the evidence below is the milestone's deliverable.
- **Environment:** WSL2 Linux 6.6.87.2-microsoft-standard-WSL2; Node 24.22.2; npm 11.19.1; Playwright 1.64.1 driving Chromium 159.0.8154.6 headless.
- **Isolation:** every run started its own daemon with a unique loopback port, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_UI_ROOTS`, and a throwaway project root. API-key variables were unset (subscription login only). No run touched the real config dirs. Every daemon and browser was stopped at the end.

## P0 — shell screenshot parity

Frozen reference: a detached, clean worktree at the pre-feature baseline `8687905` (upstream `main` before `GH-1194`), built and run the same way as the current branch. Current: `feat/terminal-first` at `f2734ba8`.

Matrix (each state × viewport × theme):

| Viewport | Light | Dark |
|---|---|---|
| 1440×900 | empty, sessions, settings | empty, sessions, settings |
| 1024×768 | empty, sessions | empty, sessions |
| 390×844 | empty, sessions | empty, sessions |

That is 16 screenshot pairs (12 matrix + 4 settings). Both builds were served from their own `packages/web-svelte/dist`; the "sessions" state was seeded with two projects and three SDK-mode transcripts (`SessionInfo.mode = "sdk"`). SDK sessions were used on purpose, so no TUI row or mode badge appears in the sidebar; the deliberate new TUI elements (mode badge, TUI/SDK picker) stay inside the session area, which is the documented P2 exception. The session area is excluded from the diff, so no live SDK turn was needed; the seeded transcripts only supply the sidebar rows and titles.

**Diff method:** both PNGs decoded with `pngjs` (already in the dependency tree through Playwright's tooling; no dependency was added). A pixel counts as different when any RGBA channel differs by more than 8/255. In the "sessions" state, the session area is excluded by masking the measured bounding box of the session-area card (the new-session tab: `x=304 y=36 w=642 h=856` at 1440×900; the measured rect is recorded per capture). Empty states and the settings dialog are compared full-frame. Reference and current PNGs, diff images and the raw JSON live outside this repository.

**Proposed threshold:** ≤ **2%** of compared pixels per pair.

**Result:** worst pair = **0.0000%** (0 differing pixels in every pair, exact and tolerant), well below the proposed threshold — **PASS**. This includes the sidebar, title bar, tab strip, the Files side panel, the empty-state card, and the settings dialog, in both themes at all three widths.

Methodology note: a first pass seeded the reference and current runs under different project paths. The only difference found (≤0.041%) was the path-hash-derived project avatar colour, i.e. a fixture artifact. Both builds were then re-run against one shared throwaway root, producing the 0.0000% result above.

## P1 — interactive shell checklist

Scripted with Playwright against the same isolated daemon, seeded with SDK sessions, plus a separate empty daemon: **41 checks, 41 passed**. 36 checks ran at 1440×900, 1024×768 and 390×844; 5 covered the empty and error states.

| Area | Check | Result |
|---|---|---|
| Responsive | no horizontal scroll at all three widths | PASS |
| Responsive | sidebar visible at 1440/1024; drawer button opens the sidebar at 390 | PASS |
| Sessions | seeded SDK rows listed at all widths | PASS |
| Menus | session row right-click context menu (5 items) | PASS |
| Menus | sidebar options menu (expand/collapse, grouping, sort) | PASS |
| Menus | Open project dialog from the empty state | PASS |
| Settings | dialog opens; 10 groups and the Appearance section render at all widths | PASS |
| Shortcuts | command palette `Ctrl+K` opens and filters | PASS |
| Shortcuts | keyboard-shortcuts dialog `Ctrl+/` | PASS |
| Shortcuts | sidebar toggle `Ctrl+B` on desktop (`mod+b` is not bound below `md`, where the sidebar is a drawer) | PASS |
| Empty state | no project shows the add-project prompt | PASS |
| Error prompt | unpaired browser shows the pairing form; an invalid token is rejected with an inline error | PASS |
| Error prompt | opening a non-existent folder shows the dialog's inline alert | PASS |

No real shell regression was found, so no shell code changed.

## P2 — TUI pane consistency with the shell

The session area is the deliberate exception (real terminal, C1); its typography, spacing, borders and header were still compared with the shell tokens:

- TUI pane header container is the same class list as the SDK `session-pane-header` (`flex h-12 shrink-0 items-center gap-2 border-b px-4`).
- Title `font-medium` and truncation, secondary cwd `text-muted-foreground`, badges `rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground`, and action buttons `rounded px-2 py-1 text-xs` with `hover:bg-muted` all match shell tokens.
- The read-only Transcript panel header (`h-10 px-3 text-sm`) follows the shell side-panel header pattern (`min-h-10 px-3 py-1 text-sm`); the display-only permission banner (`border-b px-4 py-2 text-xs`, amber tokens) follows the shell alert pattern.
- Borders, paddings, radii and font sizes are the shared Tailwind tokens; no TUI-specific font or spacing value was introduced.

**Result: PASS.** No mismatch was found, so no TUI style change was needed.

## Rebase rehearsal

- `git fetch upstream`: upstream `main` had advanced by one commit, to `a4784a74` (`GH-1194: Quick compact on a cold cache compacts by default, at any context size`).
- Local `main` was fast-forwarded to `upstream/main` for this rehearsal. The fork's remote `main` (`origin/main`) already contains the two earlier docs PRs (PR #1 and PR #2) and is not rewritten; the upstream-advance check below is the throwaway rebase, and the integration branch keeps its history.
- A throwaway worktree and branch (`GH-9-rebase-tmp`) was created from `feat/terminal-first`, then `git rebase upstream/main` was run: **29 commits replayed, no conflicts**.
- On the rebased tree: `npm run typecheck` → **0 errors** (3,344 files checked; 20 warnings in 8 files, none errors); affected tests (`cold-cache`, `settings`, `aside-server`) → **102/102 passed** in 3 files.
- Equivalence proof: the rebased tree differs from the working branch only by the upstream `GH-1194` commit (the same 9 files, +30/−19 as `git diff 8687905 a4784a74`); the fork's own diff file set (`git diff upstream/main...` name lists) is identical before and after the rebase.
- The throwaway branch and worktree were deleted. The working integration branch was not rewritten.

### Overlay diff

`git diff upstream/main...feat/terminal-first`: **172 files** — 72 added, 100 modified, 0 deleted.

- **Added (72):** the isolated modules `packages/daemon/src/tui-session/*`, `packages/daemon/src/tui-hooks/*`, `packages/daemon/src/area-tui.ts`, `packages/protocol/src/tui.ts`, `packages/web-svelte/src/tui-session/*`, the new `packages/web-svelte/src/lib/terminal-view.svelte` and `components/app/mode-badge.svelte`, their tests, and `docs/terminal-first/*`.
- **Modified upstream files (49 non-test):**
  - protocol/daemon hooks: `packages/protocol/src/index.ts`, `packages/protocol/src/wire.ts` (the `SessionInfo.mode` field, `tui.*` messages), `packages/daemon/src/{area-terminal,areas,claude-catalogue,daemon-context,opencode-catalogue,opencode2-catalogue,server,session,side-routes,terminals}.ts`.
  - web shell hooks: `packages/web-svelte/src/chrome/{sidebar,sidebar-session-row}.svelte`, `components/app/{session-actions,session-actions-delete-dialog}.svelte`, `composer/{new-session-tab-new-session,new-session-tab.types,project-picker}`, `files/{terminal-panel,terminal-panel-terminal-view}.svelte`, `shell/{app-actions,app-connection,app-send,app-workspace,app-types,app-fake-daemon,app-terminal-lazy-harness,session-tab,shell-dialogs,shell-new-session,shell-session-tabs}.svelte.ts`, and the shared `packages/web/src/*` modules (client, sessions, session-action, session-filters, sidebar-menus, i18n, new-session).
  - docs shot fixtures: `docs/site/shots/demo.ts`, `docs/site/shots/scene.ts` (one `mode: "sdk"` field each).
- **Modified upstream tests (51):** mostly one-line fixture updates adding `mode: "sdk"` where the new required field changed a `SessionInfo` literal. The complete list is reproducible with `git diff --name-status upstream/main...feat/terminal-first`.

Largest upstream hook: `packages/web-svelte/src/files/terminal-panel-terminal-view.svelte` (−250 lines) because its xterm logic was extracted, unchanged, into the new shared `lib/terminal-view.svelte` so the TUI pane and the Shell Terminal use one implementation (DESIGN §11).

## Full suite

- `npm test` (release-style full Vitest run): **601 test files passed; 11,100 tests passed, 8 skipped, 2 todo (11,110 total); 0 failed; 328.16 s**. Exit code 0.
- `npm run typecheck` on the working branch: **0 errors** (3,330 files in `svelte-check`; 20 warnings in 8 files); the six TypeScript workspaces and `docs/site` also pass. Exit code 0.
- The Playwright e2e suite (real Claude, local only) was not run: the milestone brief scopes the release run to `npm test`, and shell parity is covered by the P0 matrix and P1 checklist above.
- Known load flake: the sidebar search-filter test in `packages/web-svelte/src/chrome/sidebar.svelte.test.ts` **passed in this run**, so no baseline comparison was needed. The run was otherwise green; no flake occurred.

## Evidence paths (outside this repository)

Stored in the operator's notes workspace, not committed:

- `terminal-first/GH-9-evidence/ref/` — frozen-reference PNGs and per-capture JSON (16).
- `terminal-first/GH-9-evidence/cur/` — current PNGs and per-capture JSON (16).
- `terminal-first/GH-9-evidence/diff-results.json` — per-pair pixel counts, masks, bounding boxes; `diff-*.png` overlays.
- `terminal-first/GH-9-evidence/checks/p1-checks.json` — the P1 checklist with pass/fail and evidence text.
- The capture/diff scripts and daemon logs are throwaway files outside the repository; they are not needed to reproduce the results with the committed matrix description.

# Acceptance results — M5 performance, security, and operations hardening

- **Date:** 2026-12-12
- **Code under test:** `GH-10-m5-hardening`, based on `feat/terminal-first` at `9e51712a` (M4). The tests and the perf harness are in this change.
- **Environment:** WSL2 Linux `6.6.87.2-microsoft-standard-WSL2` on x86-64; AMD Ryzen 7 8745H (16 cores, 19.5 GB RAM); Node `24.22.2`; npm `11.19.1`; Playwright `1.64.1` driving Chromium `159.0.8154.6` (headless, the installed `chromium-1255` via `executablePath`, because the pinned download was unavailable — the same workaround as M4).
- **Isolation:** the perf harness and every test run use a unique loopback port, throwaway `XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`CLAUDE_CONFIG_DIR`, a throwaway project root, and a private tmux socket under the throwaway state dir. `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` are unset. No real `claude` runs anywhere: the perf pane runs `packages/e2e/perf/fake-tui.mjs` through `CLAUDE_UI_CLAUDE_BIN`, and the unit/integration tests use the fake tmux/PTY/FIFO seams (C11). Every daemon, browser and private tmux server was stopped at the end.

## Q1 — latency (A3)

**Method.** `packages/e2e/perf/tui-budgets.ts` starts an isolated daemon, creates one TUI Session with the fake TUI (24×80 full-frame redraw), then drives the real web app in Chromium. A TCP proxy in front of the daemon adds **15 ms one-way latency**; the measured request RTT is **34.3 ms p50**, i.e. the Tailscale-class 30–50 ms band. Three runs; each run measures 40 typed keys with the 30 fps redraw paused (Q1) and again under the 30 fps load, ~8 s of frames for output-to-paint, then 3 reconnects and 3 reload replays. Numbers below are the median of the 3 runs; "worst" is across the 3 runs.

| Budget | Limit | Measured (Tailscale-class, RTT 34.3 ms) | Result |
|---|---|---|---|
| key-to-echo p95 (redraw paused) | ≤ 50 ms | **42.6 ms** (p50 38.4 ms) | PASS |
| key-to-echo p95 (under 24×80 @ 30 fps) | ≤ 50 ms | **43.9 ms** | PASS |
| output-to-paint p95 | ≤ 100 ms | **20.6 ms** (p50 12.2 ms) | PASS |
| reconnect (network restored → connected + new frame) | ≤ 2 s | **67.3 ms worst** | PASS |
| replay first screen (attach → first painted screen) | ≤ 500 ms | **323.6 ms worst** (median 313.2 ms) | PASS |
| long tasks (> 50 ms) during the runs | none sustained | **0** (max 0 ms) | PASS |

Key-to-echo is measured from the page `keydown` to the echo frame *received* by the page (transport); painting is the separate output-to-paint budget. A calibration without the browser (input on a harness socket → echo) was **36.1 ms p50** on the same path, so the browser adds ~6.5 ms. The `TCP_NODELAY` setting on both proxy legs matters: with Nagle + a delayed ACK the page saw ~75 ms p95 while the harness saw ~40 ms, an artifact of the loopback proxy rather than the product.

**Local run** (same hardware/browser, no injected latency; measured request RTT 3.4 ms):

| Budget | Limit | Local |
|---|---|---|
| key-to-echo p95 | ≤ 50 ms | **12.2 ms** (p50 8.4 ms; 20.0 ms under 30 fps) |
| output-to-paint p95 | ≤ 100 ms | **22.0 ms** (p50 14.5 ms) |
| reconnect worst | ≤ 2 s | **38.0 ms** |
| replay first screen worst | ≤ 500 ms | **312.6 ms** |

## Q2 — throughput and memory (A3)

10 minutes of continuous **24×80 @ 30 fps** full-frame output in the same isolated setup under the 15 ms one-way proxy. Samples every 15 s: daemon RSS (`process.memoryUsage().rss`, the daemon runs in the harness process, so this also includes the harness's small bookkeeping), browser JS heap/nodes/listeners (CDP `Performance.getMetrics`), frames received, and long tasks. The steady-state baseline is the sample at 60 s (the first 15 s interval includes page warm-up); the final sample is at 603.7 s.

| Measure | Baseline (60 s) | Final (603.7 s) | Growth | Limit | Result |
|---|---|---|---|---|---|
| Browser JS heap | 14.3 MB | 13.2 MB | **−7.7%** | no sustained > 10% | PASS |
| Daemon+wrapper RSS | 370.6 MB | 390.8 MB | **+5.5%** | ≤ 10% | PASS |
| DOM nodes / JS listeners | 5,739 / 275 | 6,053 / 275 | stable | — | PASS |
| Frames received / output bytes | 1,820 / 5.96 MB | 18,215 / 59.67 MB | 18,215 frames ≈ **30.4 fps** | no dropped stream | PASS |
| Long tasks (> 50 ms) | 0 | 0 | 0 | none sustained | PASS |

**Implementation hardening found by this trace.** Two allocation hot spots were fixed so RSS stays flat rather than climbing on garbage alone:
- `fifo.ts` reuses one 64 KiB read buffer per FIFO source instead of allocating a fresh one every 5 ms (12.8 MB/s of garbage at idle); `onChunk` consumers copy.
- `TuiRingBuffer` keeps an array of owned chunks and concatenates only in `snapshot()`; the old append copied the whole 1 MiB ring on every FIFO poll once full. `append` also copies the incoming chunk, because the FIFO reader now reuses its buffer (a regression test pins this).

The 30 fps figure comes from 18,215 `TICK` frames over 600 s (≈30.36 fps; the fake drops a frame only when the pane is behind).

## B2 additions — 8 MiB burst, 390×844 phone, three concurrent sessions (final review)

- **Date:** 2026-12-12. **Code under test:** this final-review branch (based on `f697595a`); the harness (`packages/e2e/perf/tui-budgets.ts` and `fake-tui.mjs`) is extended in this change.
- **Environment:** the same WSL2 host as M5 (AMD Ryzen 7 8745H, 16 cores, 19.5 GB RAM; Node `24.22.2`; Chromium `159.0.8154.6` headless/software rendering). One run with the Q1 harness's 15 ms one-way proxy; measured request RTT **33.5 ms** (Tailscale-class). The Q1/Q2 tables above remain the three-run medians.
- **Baseline:** the committed synthetic harness is the regression baseline. There is no pre-M5 session-area baseline, so "session-area p95 regresses >10%" is measured against these numbers from here; a regression blocks a merge.

| Extra | Measurement | Result |
|---|---|---|
| 8 MiB burst | **8.1 MiB** reached the page in **1,021.8 ms** (**7.9 MiB/s**; 101.3% of the requested 8 MiB because line framing overshoots); complete delivery; 0 long tasks during the burst; after a reload the 1 MiB ring replayed the burst tail. | PASS |
| 390×844 phone | horizontal overflow **0 px**; terminal **372 px** wide; output-to-paint p95 **18.6 ms**; 60 frames over 2 s; 0 long tasks. | PASS |
| 3 concurrent sessions | 3 sessions × 24×80 @ 30 fps for 15 s: **90.5 fps aggregate** (**30.2/session**); daemon+wrapper RSS **−5.1 MB** (flat); one **115 ms** long task during the three-page setup, not a sustained stall. | PASS |

The same run measured Q1 on one session: key-to-echo p95 **47.0 ms** (under the 30 fps load **42.6 ms**), output-to-paint p95 **21.9 ms**, reconnect worst **68.7 ms**, replay first screen worst **374.2 ms** — all inside their budgets.

## Renderer decision (ADR-0005)

**DOM renderer kept; `@xterm/addon-webgl` was not added.** The addon is not in the lockfile, and a targeted install (`npm install --save-exact @xterm/addon-webgl@0.19.0 -w @claude-ui/web-svelte`) was refused by the environment's permission classifier because the brief fixes dependency management to `npm ci` only. Per the brief ("if it cannot be added cleanly, keep the DOM renderer and record why") the DOM renderer remains. This is not a measured loss: with the DOM renderer the session-area output-to-paint p95 is **20.6 ms** under the 24×80 @ 30 fps load, comfortably inside the 100 ms budget, and the 10-minute trace shows no sustained memory growth (above). The comparison "with WebGL" is not available in this environment; a future change that adds the addon must verify `npm ls @anthropic-ai/claude-agent-sdk @pierre/diffs` still reports the pinned `0.3.285` / `1.5.1`.

## Resize arbitration (C4, A7 step 2)

`packages/web/src/resize-throttle.ts` coalesces ResizeObserver calls into one `terminal.resize` per 50 ms window and keeps **the last size**. The TUI pane cancels a queued size as soon as its tab becomes inactive or the pane unmounts, so a hidden tab never writes a size. Tests: `packages/web/src/resize-throttle.test.ts` (storm → one send of the last size; a later window sends again; cancel drops the pending size; invalid sizes rejected) and `packages/web-svelte/src/tui-session/session-pane-tui.svelte.test.ts` ("a resize storm sends one size: the last one"; "a size queued before the tab was hidden is never sent").

## A5 — security matrix

| Check | Evidence | Result |
|---|---|---|
| Forged Origin on the WebSocket (foreign, wrong port, `null`), even with the valid token | `tui-security-a5.test.ts` (real daemon, `unexpected-response` status) | 403 PASS |
| Forged Origin on the HTTP hook endpoint | `tui-security-a5.test.ts` + `tui-hooks/endpoint.test.ts` | 403 PASS |
| Hook endpoint: non-loopback Host from a loopback peer, proxy `Forwarded`/`X-Forwarded-*`, browser `Sec-Fetch-Site` | `tui-hooks/endpoint.test.ts` | 403 PASS |
| Hook endpoint: unknown session (404), bad token (401), malformed path (404), non-POST (405) | `tui-hooks/endpoint.test.ts` | PASS |
| Hook body: > 512 KiB by `Content-Length` and while streaming chunked (413), invalid JSON (400) | `tui-hooks/endpoint.test.ts` | PASS |
| cwd traversal: outside root, `..` escapes, symlink resolving outside the roots | `tui-security-a5.test.ts` through the real `tui.create` gate | `cwd_not_allowed` PASS |
| Command injection through the start command (folder name, session id, binary path with quotes/`$()`/backticks) | `tui-security-a5.test.ts`: the generated command runs in a real `/bin/sh`; no marker file; quote unit cases in `quote.test.ts` | PASS |
| tmux/shell argv boundary (the worst-case cwd is one argv element; no extra words) | `tui-security-a5.test.ts` with the recording `TmuxAdapter` runner | PASS |
| Logs carry no token/hook body/typed input | `tui-hooks/endpoint.test.ts` (path/token/body absent) + `tui-security-a5.test.ts` (permission hook with a secret command; only `event=` fields) | PASS |
| No new inline scripts; CSP intact | `tui-security-a5.test.ts`: `index.html` has one external `type="module"` script and no inline handler; `APP_CSP` keeps `script-src 'self' 'wasm-unsafe-eval'` (no `unsafe-inline`/`unsafe-eval`), `object-src 'none'`, `frame-ancestors 'none'`; the existing static/CSP tests still pass | PASS |

The existing daemon origin tests (`server.test.ts` › "WebSocket auth and origin check" and "origin rules" for `/media` and `/artifact`) cover the remaining HTTP origin cases and were not duplicated.

## Fail-fast and operations (A6, R10, Q8)

- **Port conflict:** `packages/daemon/src/port-conflict.ts` maps `EADDRINUSE` on `server.listen` to one message with the platform's check commands (`ss`/`lsof`, `netstat`/`Get-NetTCPConnection`, macOS `lsof`), the WSL mirrored-networking hint (`netstat` in PowerShell, `networkingMode=nat` + `wsl --shutdown`), and `claude-ui --port <n>`; the daemon exits 1 instead of printing a stack trace. Wired in `main.ts`; unit-tested in `port-conflict.test.ts`.
- **tmux missing:** `tmux_missing` now carries the per-package-manager install command (`apt`/`dnf`/`pacman`/`brew`); asserted in `tmux.test.ts`, surfaced unchanged for create and restart. There is no silent no-tmux fallback (C12).
- **FIFO loss:** the runtime re-establishes the pipe-pane writer and re-opens the reader **once**; a second loss marks the session `exited`. A repair failure exits instead of streaming blind. Tested in `runtime.test.ts` (reconnect once, a live chunk still reaches a listener, second loss exits; failed repair exits). Manager wiring re-runs `ensureFifo` + `pipe-pane`.
- **Attach PTY death:** existing one-respawn policy retained and now logs the exit; the second death exits (existing `runtime.test.ts`).
- **Dead tombstones:** recorded with the exit code, killed, and their stale FIFO removed; the dead-tombstone reconcile test now asserts the FIFO is gone. Stale `exited` rows older than 7 days are pruned (existing test).
- **Partial FIFO sweep:** pruned and `gone` rows also remove their FIFO; restart/create recreates it.
- **Structured logs:** `packages/daemon/src/tui-log.ts` emits `tui event=<name> key=value …` for `session.created`, `state` transitions (with `previous`), `attach`/`detach` (with listener count), `reconnect`, `pty.respawn`, `pty.exit` (exit code), `fifo.reconnect`/`fifo.lost`, `hook.rejected` (redacted reason), `tombstone.cleaned`, and adoption. Values are explicitly chosen (never a token/body/input) and quotes/escapes whitespace. Format is unit-tested in `tui-log.test.ts`; redaction is asserted in the security matrix.
- **Ops doc:** `docs/terminal-first/OPS.md` covers the trust/isolation warning, the systemd user unit + `loginctl enable-linger`, upgrade steps (`claude-ui update`, `npm ci` only, pinned dependency check), `claude` version display/update (`CLAUDE_UI_CLAUDE_BIN` or the SDK-bundled CLI), 0600/0700 config/state files with a verification command, log fields/aggregations, and troubleshooting for the port, tmux, FIFO/PTY and hook cases.
- **Optional leftovers:** `tui.media` was not added — the transcript timeline already turns images beyond the inline/budget caps into typed `omittedImage` markers (`tui-hooks/timeline.ts`). Tail-based transcript paging is already the `tui.transcript` `before`/`limit` contract from M2. The FIFO sweep above was cheap and is included.

## Full suite (release-style)

- `npm run typecheck`: **0 errors** (svelte-check: 3,331 files; 20 warnings in 8 files, all pre-existing); the six TypeScript workspaces and `docs/site` pass. Exit 0.
- `npm test` (full Vitest run, release-style): **605 test files passed; 11,130 tests passed, 8 skipped, 2 todo (11,140 total); 0 failed; 339.46 s**. Exit 0.
- The first full run caught one existing test that assumed an immediate resize send (`tui-tabs-persist.svelte.test.ts`); it now waits out the 50 ms window and passes. No product code changed for it.
- New tests: `resize-throttle.test.ts` (user-visible), `port-conflict.test.ts` (user-visible), `tui-log.test.ts` (contract), `tui-security-a5.test.ts` (user-visible + contract), plus additions to `runtime.test.ts`, `ring-buffer.test.ts`, `tmux.test.ts`, `manager-reconcile.test.ts`, `session-pane-tui.svelte.test.ts` and `tui-tabs-persist.svelte.test.ts`. Risks covered: resize storms/hidden tabs (C4), forged Origin/cwd/symlink/injection/log/CSP (A5), fail-fast copy (R10/A6), log shape (Q8), FIFO recovery and buffer reuse (A6/Q2).

## Evidence and residual risks

- Raw perf JSON (three runs, per-sample memory trace, browser/CDP metrics, calibration, hardware/network) is kept **outside** the repository under the operator's throwaway report dir for this run; the committed harness reproduces it with `--report-dir`. No hostname, token, home path or personal data is in the results.
- **Residual risks:** (1) the Q1/Q2 numbers come from one WSL2 host with software rendering and a synthetic TUI; a real Claude TUI, a GPU-backed browser, a phone and a real Tailscale path can differ. (2) The session-area p95 has no pre-M5 baseline, so the ">10% regression blocks merges" gate is documented but has no historical comparator; the harness is the baseline from here. (3) WebGL was not evaluated (dependency install blocked); the DOM renderer met the budgets under this load. (4) The hook endpoint's non-loopback **peer** case is exercised through the `sameMachine` seam (a real non-loopback peer needs a second interface); the Host/forwarded-header/browser-header cases run over a real socket. (5) `sweepFifo` on a `gone` row assumes a temporarily unreachable tmux server also has no live writer; restart recreates the FIFO, so the failure mode is a lost pipe until restart, not a lost session.

# Acceptance results — A1 / A2 / A7 records (final review)

- **Date:** 2026-12-12
- **Code under test:** `feat/terminal-first` at `f697595a` (the M0–M5 integration tip). The final-review branch adds the A1/A2/A3/A4/A5/A6 fixes and the C cleanups; the observations below are the milestone evidence for the same behaviour, re-checked against this tree.
- **Environment:** WSL2 Linux `6.6.87.2-microsoft-standard-WSL2` on x86-64; Node `24.22.2`; npm `11.19.1`; Chromium `159.0.8154.6` (headless, the installed `chromium-1255`); the real `claude` CLI for the A1/A7 observations on an isolated instance; fake PTY/tmux suites for the automated matrix (C11).
- **Isolation:** every run used a unique loopback port, throwaway `XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`CLAUDE_CONFIG_DIR`, a throwaway project root and its private `<stateDir>/tmux.sock`; `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` were unset. Every daemon, browser and private tmux server was stopped at the end.
- **`/ship` was not executed.** Typing `/shi` showed the completion list (`/ship`, `/steward`); Esc closed it. The command's documented side effects (commit, push, PR, long watch) were avoided on purpose.

## A1 — end to end

| Evidence group | Observation | Result |
|---|---|---|
| M0, real app | Typing `/shi` opened the completion list with `/ship` and `/steward`; the real Claude Code TUI rendered (colors, cursor); CJK/emoji/wide characters rendered; `/exit` ended the TUI and the row showed exited. | PASS |
| M0, real app | Refresh/reconnect: the terminal cleared, replayed the recent output, and accepted input again. | PASS |
| M1, isolated real `claude` | Daemon restart: the live session reconnected and `capture-pane` replayed its screen; a dead pane left a tombstone whose exit code `0` was recorded and then cleaned; `/clear` drift re-reconciled to the new Claude Session ID; Restart resumed the **post-`/clear`** conversation. | PASS |
| M3, isolated | Two sessions ran with independent terminal sizes; two tabs on one session kept one Attach PTY with input only from the focused tab; closing a tab kept its tmux session; the 390×844 phone viewport loaded and the key bar sent Esc/Tab/arrows/Ctrl; Delete left the Claude Code transcript byte-identical. | PASS |

## A2 — semantic side channel (Transcript + Hooks, no screen parsing)

| Evidence group | Observation | Result |
|---|---|---|
| M2 hook matrix | Hook endpoint auth: unknown session 404, bad token 401, malformed path 404, oversized body 413; forged Origin rejected (403). | PASS |
| M2 UI | The Transcript panel showed the human prompt / assistant text / tool card; the permission banner was display-only (no answer buttons) while the TUI owned the dialog. | PASS |
| M2 degradation | A hook endpoint stopped with `SIGSTOP` left TUI input and output unaffected (sidebar degraded only); `/clear` kept the session running and switched the transcript. | PASS |
| Code review (C2) | No terminal-screen/ANSI parsing feeds messages, tool cards or permission state; semantics come only from the Transcript and Hooks. | PASS |
| Final review, A6 | The CLI's `PermissionDenied` hook resolves the open card as `deny`; `PostToolUseFailure` is not mapped to deny. If an older CLI emits no `PermissionDenied`, the documented fallback is the 5 s card TTL (`timeout`), with `needs_input` kept. | PASS |

## A7 — multiple clients and state

| Evidence group | Observation | Result |
|---|---|---|
| M3 | Two tabs on one session: input from the focused tab never interleaved into the other, and a resize was sent only from the focused tab (last writer wins, 50 ms throttle). | PASS |
| M2/M3 | With no subscriber a finished turn showed the `idle` base state; attaching added the `attached` badge without changing the base state. | PASS |
| M1/M2 | `/clear` inside the TUI, then a daemon restart: Attach resumed the reconciled new transcript, not the stale metadata target. | PASS |

**Evidence paths:** the captures, logs and manual checklists live in the operator's notes workspace outside this repository (`terminal-first/GH-*` evidence folders); the committed summaries here contain no hostname, home path, token or personal data.

## Recorded deviations

- **`origin/main` history:** it contains the two earlier docs PRs (the shell-parity evidence and the M4 evidence link), so it differs from `upstream/main` by history. It is intentionally not rewritten. The rebase rehearsal (a throwaway branch from `feat/terminal-first` onto upstream `a4784a74`) replayed 29 commits with no conflicts; typecheck 0 errors and the affected tests 102/102 passed on the rebased tree. See the M4 section above.
- **Real-Claude Cucumber e2e:** not run. The suite needs a live Claude account and is excluded by C11 from automated runs; this review used no signed-in account. The release-style `npm test` suite passed (see the M5 section).
- **Renderer (ADR-0005):** `@xterm/addon-webgl` could not be added (not in the lockfile; a targeted install was refused by the environment's permission boundary, and only `npm ci` is allowed). The DOM renderer measured output-to-paint p95 **20.6 ms** under 24×80 @ 30 fps. The optional ghostty-web A/B was not run; it is an observation item, not an MVP gate.
- **Structural follow-up:** `packages/daemon/src/tui-session/manager.ts` remains a single ~1,285-line module. Splitting it (registry/runtime/hooks/cards) is deliberately deferred; the 40+ focused tests above pin its current behaviour.
- **Deliberate, not changed:** the `@mode` list/filter stays (R15, tested); a TUI create still does not send the typed first prompt (the toast now says the typed message is not sent and attached images are delivered as file paths); `main` keeps the fork's docs-PR history; manager size and WebGL remain follow-ups.
