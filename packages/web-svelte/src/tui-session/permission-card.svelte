<script lang="ts">
  import type { PermissionCard } from "@claude-ui/protocol";
  import ShieldAlertIcon from "@lucide/svelte/icons/shield-alert";
  import { t } from "@/lib/runes/i18n.svelte";

  /** The display-only Permission Card (DESIGN §10.1, M2): the TUI owns the dialog, so this banner only names the request.
   *  It has no buttons: the web never answers a permission. Fed by `app.conn.tuiCards[sessionId]`. */
  interface Props {
    card: PermissionCard | undefined;
  }
  let { card }: Props = $props();
</script>

{#if card}
  <div class="flex shrink-0 items-center gap-2 border-b bg-amber-500/10 px-4 py-2 text-xs" role="status" data-testid="tui-permission-card">
    <ShieldAlertIcon class="size-4 shrink-0 text-amber-600" aria-hidden="true" />
    <span class="shrink-0 font-medium">{t("tui.permission.title")}</span>
    <span class="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono" data-testid="tui-permission-tool">{card.tool}</span>
    <span class="min-w-0 truncate text-muted-foreground" title={card.summary} data-testid="tui-permission-summary">{card.summary}</span>
    <span class="ml-auto shrink-0 text-muted-foreground" data-testid="tui-permission-hint">{t("tui.permission.answerInTerminal")}</span>
  </div>
{/if}
