<script lang="ts">
  // The new-session tab and the starting-session card (App.tsx 4596-4636).
  import { LOCAL_SIDE, type AgentsResult, type CommandsResult } from "@claude-ui/protocol";
  import { projectOf, worktreeName } from "@web/sessions.ts";
  import { NEW_TAB } from "@web/tabs.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import NewSessionTab from "@/composer/new-session-tab.svelte";
  import StartingSession from "@/composer/starting-session.svelte";
  import { useApp } from "./app-context.ts";

  const app = useApp();
  const commandsRev = $derived(Object.values(app.conn.configChanged).reduce((a, b) => a + b, 0));
  const uploadDraft = $derived(app.send.uploadDraft);
  const job = $derived(app.actions.worktreeJob);
  const pending = $derived(app.send.optimistic[NEW_TAB]);
  // R15/C9: a TUI Session runs only on the Hub's own machine (DESIGN §16): Side projects and Side worktrees are disabled
  // in the pickers with the reason, while the SDK mode keeps them.
  // The runtime meaning (createSession): absent = SDK; only an explicit "tui" is Hub-local. `!== "sdk"` would treat a
  // draft whose mode was lost as TUI and block every Side project.
  const hubOnly = $derived(app.send.draft.sessionMode === "tui");
  const sideReason = $derived(t("tui.hubOnlyProject"));
  const onHub = (cwd: string) => app.conn.sideOf.sideOf(cwd) === LOCAL_SIDE;
  const projectAllow = $derived((cwd: string) => (hubOnly && !onHub(cwd) ? { ok: false as const, reason: sideReason } : { ok: true as const }));
  // Opening the tab (or switching to TUI, or picking TUI after an SDK pick) with a Side project selected moves the
  // draft to the Hub's first project: the picker cannot start there and Enter must never send a Side path to tui.create.
  $effect(() => {
    if (!hubOnly) return;
    const project = app.send.draftProject;
    if (!project || onHub(project)) return;
    const hub = app.conn.projects.find(onHub);
    if (hub) app.send.draftCwd = hub;
  });
</script>

<!-- Mounted while the tab is open: hidden, it keeps its draft; replaced by the created session, it starts empty next time. -->
{#if app.ws.tabs.includes(NEW_TAB)}
  <NewSessionTab
    active={app.ws.activeId === NEW_TAB && !pending?.length}
    projects={app.conn.projects}
    worktrees={app.conn.worktrees}
    cwd={app.send.draftProject}
    onCwd={(c) => {
      app.send.draftCwd = c;
      if (app.actions.worktreeJob?.error) app.actions.worktreeJob = undefined;
    }}
    onNewWorktree={(p) => void app.actions.newWorktree(p)}
    worktreeJob={job?.project === projectOf(app.send.draftProject ?? "", app.conn.worktrees) ? job : undefined}
    models={app.conn.modelsOf(app.send.draftEngine, app.send.draftProject)}
    modelFooter={app.conn.modelFooterOf(app.send.draftEngine, app.send.draftProject)}
    draft={app.send.draft}
    onDraft={(d) => {
      // An SDK pick keeps the Side project; a TUI switch moves the draft to the Hub (the effect above also covers a
      // Side project already selected when the tab opens).
      if (d.sessionMode === "tui" && app.send.draftProject && !onHub(app.send.draftProject)) {
        const hub = app.conn.projects.find(onHub);
        if (hub) app.send.draftCwd = hub;
      }
      app.send.changeDraft(d);
    }}
    modes={app.send.draftModes}
    caps={app.send.engineEntry?.capabilities}
    onOpenOpenCodeSettings={(engine) => app.cmds.openSettingsGroup(engine)}
    onOpenProject={() => (app.actions.openingProject = "open")}
    onNewProject={() => (app.actions.openingProject = "new")}
    onCloneRepo={() => (app.actions.openingProject = "clone")}
    onOpenPath={() => (app.paneTab.pathDialog = { value: "" })}
    onUpload={uploadDraft}
    onSearch={(cwd) => app.send.search(cwd)}
    {commandsRev}
    onCommands={(cwd, engine) => app.conn.client!.request<CommandsResult>({ type: "session.commands", cwd, engine }).then((r) => r.commands)}
    onAgents={(cwd, engine) => app.conn.client!.request<AgentsResult>({ type: "session.agents", cwd, engine })}
    onStart={(cwd, opts, first) => app.send.createSession(cwd, opts, first)}
    onDialog={(d, arg) => app.cmds.openDialog(d, arg)}
    bind:inputRef={app.send.newPrompt}
    connected={app.conn.connected}
    insert={app.ws.activeId === NEW_TAB ? app.send.insert : undefined}
    onInserted={() => (app.send.insert = undefined)}
    {projectAllow}
  />
{/if}
{#if app.ws.activeId === NEW_TAB && !!pending?.length && app.send.draftProject}
  <!-- The height of the pane tabs row the session card has below lg (28px + the main gap): the prompt does not move when the session shows. -->
  <div class="h-7 shrink-0 lg:hidden" aria-hidden="true"></div>
  <StartingSession cwd={app.send.draftProject} place={worktreeName(app.send.draftProject, app.conn.worktrees)} {pending} />
{/if}
