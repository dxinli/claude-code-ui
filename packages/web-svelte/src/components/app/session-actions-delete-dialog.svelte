<script lang="ts">
  import { t } from "@/lib/runes/i18n.svelte";
  import ConfirmDialog from "./session-actions-confirm-dialog.svelte";

  // `tui`: a TUI Session (R15) — its delete kills tmux and removes its record; the Claude Code transcript is kept (C5).
  let { title, tui = false, onConfirm, onCancel }: { title?: string; tui?: boolean; onConfirm: () => void; onCancel: () => void } = $props();
</script>

<ConfirmDialog
  open={title !== undefined}
  title={t("sidebar.deleteSession.title")}
  description={t(tui ? "sidebar.deleteSession.tuiBody" : "sidebar.deleteSession.body", { title: title ?? "" })}
  confirm={t("sidebar.delete")}
  destructive
  {onConfirm}
  {onCancel}
  testId="delete"
/>
