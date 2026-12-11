<script lang="ts">
  import type { SessionInfo } from "@claude-ui/protocol";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The TUI Session's header (DESIGN section 11): the name, the cwd, the TUI mode label, the connection/state, the
   *  Restart / New conversation actions of an exited session (DESIGN section 5) and the close-tab action. The
   *  composer/timeline/permission shelf stay hidden for this mode (C1/C13). */
  interface Props {
    session: SessionInfo;
    state?: "running" | "needs_input" | "idle" | "exited";
    attached?: boolean;
    error: string | undefined;
    onCloseTab: () => void;
    /** Restarts the exited session, resuming its reconciled Claude Session ID. */
    onRestart?: () => void;
    /** Starts a new conversation (a new Claude Session ID). */
    onRestartFresh?: () => void;
    /** A restart request is in flight: the buttons are disabled. */
    restarting?: boolean;
  }
  let { session, state, attached, error, onCloseTab, onRestart, onRestartFresh, restarting = false }: Props = $props();
</script>

<header class="flex h-12 shrink-0 items-center gap-2 border-b px-4" data-testid="tui-session-header">
  <span class="min-w-0 truncate font-medium" title={session.cwd} data-testid="tui-session-name">{session.cwd.split("/").pop()}</span>
  <span class="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-testid="tui-session-mode">{t("tui.mode")}</span>
  <span class="min-w-0 truncate text-muted-foreground" title={session.cwd}>{session.cwd}</span>
  {#if state}
    <span class="rounded bg-muted px-2 py-0.5 text-xs" data-testid="tui-session-state">{state}</span>
  {/if}
  {#if attached}
    <span class="rounded bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-600" data-testid="tui-session-attached">{t("tui.attached")}</span>
  {/if}
  {#if error}
    <span class="min-w-0 truncate text-xs text-destructive" title={error} data-testid="tui-session-error">{error}</span>
  {/if}
  {#if state === "exited"}
    <div class="ml-auto flex shrink-0 gap-1">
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
    </div>
  {/if}
  <button class="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted {state === "exited" ? "" : "ml-auto"}" data-testid="tui-session-close" onclick={onCloseTab}>
    {t("tui.closeTab")}
  </button>
</header>
