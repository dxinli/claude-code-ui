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