<script lang="ts">
  // The mode badge of a TUI Session row (R11/R15): the row's engine slot shows this instead of an Engine mark, since a
  // TUI Session always runs Claude and the mode is the fact the row must tell. Icon-only, like the Engine tag, so a
  // narrow sidebar keeps its width for the title; the name is in the tooltip and for screen readers.
  import MonitorIcon from "@lucide/svelte/icons/monitor";
  import { t } from "@/lib/runes/i18n.svelte";

  let { compact = false }: { compact?: boolean } = $props();
</script>

<span class="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground" title={t("tui.mode")} data-testid="mode-badge" data-mode="tui">
  <MonitorIcon aria-hidden="true" class="size-3.5" />
  {#if !compact}<span class="text-[10px] font-[530] leading-none tracking-wide">{t("tui.mode")}</span>{/if}
  <span class="sr-only">{t("tui.mode")}</span>
</span>
