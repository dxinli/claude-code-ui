<script lang="ts">
  import type { SessionInfo } from "@claude-ui/protocol";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The TUI Session's header (DESIGN section 11): the row title, the cwd, the TUI mode label, the connection/state, the
   *  live activity and hook health (M2), the Transcript toggle, the Restart / New conversation actions of an exited
   *  session (DESIGN section 5) and the close-tab action. The composer/timeline/permission shelf stay hidden for this
   *  mode (C1/C13): the transcript panel is read-only and the permission card is display-only. */
  interface Props {
    session: SessionInfo;
    /** The row title (list `title`): the first human prompt once the transcript names it, else the folder name. */
    title?: string;
    state?: "running" | "needs_input" | "idle" | "exited";
    attached?: boolean;
    /** The latest hook activity line. */
    activity?: string;
    /** The hook channel's health: "unknown" before the first event, "degraded" when no hook arrives. */
    hooks?: "ok" | "degraded" | "unknown";
    error: string | undefined;
    /** The read-only transcript panel is open. */
    transcriptOpen?: boolean;
    onToggleTranscript?: () => void;
    onCloseTab: () => void;
    /** A1: closes the running session (its record stays as exited and restartable), distinct from Delete. */
    onCloseSession?: () => void;
    /** Restarts the exited session, resuming its reconciled Claude Session ID. */
    onRestart?: () => void;
    /** Starts a new conversation (a new Claude Session ID). */
    onRestartFresh?: () => void;
    /** A restart request is in flight: the buttons are disabled. */
    restarting?: boolean;
  }
  let { session, title, state, attached, activity, hooks, error, transcriptOpen = false, onToggleTranscript, onCloseTab, onCloseSession, onRestart, onRestartFresh, restarting = false }: Props = $props();
</script>

<header class="flex h-12 shrink-0 items-center gap-2 border-b px-4" data-testid="tui-session-header">
  <span class="min-w-0 truncate font-medium" title={session.cwd} data-testid="tui-session-name">{title || session.cwd.split("/").pop()}</span>
  <span class="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-testid="tui-session-mode">{t("tui.mode")}</span>
  <span class="hidden min-w-0 truncate text-muted-foreground sm:inline" title={session.cwd}>{session.cwd}</span>
  {#if state}
    <span class="rounded bg-muted px-2 py-0.5 text-xs" data-testid="tui-session-state">{t(`tui.state.${state}`)}</span>
  {/if}
  {#if attached}
    <span class="rounded bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600" data-testid="tui-session-attached">{t("tui.attached")}</span>
  {/if}
  {#if activity}
    <span class="min-w-0 truncate text-xs text-muted-foreground" title={activity} data-testid="tui-session-activity">{activity}</span>
  {/if}
  {#if hooks === "degraded"}
    <span class="shrink-0 rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-600" data-testid="tui-hooks-degraded">{t("tui.activityUnavailable")}</span>
  {/if}
  {#if error}
    <span class="min-w-0 truncate text-xs text-destructive" title={error} data-testid="tui-session-error">{error}</span>
  {/if}
  {#if onToggleTranscript}
    <button
      class="shrink-0 rounded px-2 py-1 text-xs {transcriptOpen ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted'}"
      data-testid="tui-transcript-toggle"
      aria-pressed={transcriptOpen}
      onclick={onToggleTranscript}>{t("tui.transcript")}</button>
  {/if}
  <div class="ml-auto flex shrink-0 items-center gap-1">
    {#if state === "exited"}
      {#if onRestartFresh}
        <button class="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50" data-testid="tui-session-restart-fresh" disabled={restarting} onclick={onRestartFresh}>
          {t("tui.restartFresh")}
        </button>
      {/if}
      {#if onRestart}
        <button class="shrink-0 rounded bg-primary px-2 py-1 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50" data-testid="tui-session-restart" disabled={restarting} onclick={onRestart}>
          {restarting ? t("tui.restarting") : t("tui.restart")}
        </button>
      {/if}
    {:else if onCloseSession}
      <button class="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted" data-testid="tui-session-close-session" onclick={onCloseSession}>
        {t("tui.closeSession")}
      </button>
    {/if}
    <button class="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted" data-testid="tui-session-close" onclick={onCloseTab}>
      {t("tui.closeTab")}
    </button>
  </div>
</header>
