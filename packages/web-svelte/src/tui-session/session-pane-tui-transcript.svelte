<script lang="ts">
  import type { Client } from "@/files/terminal-panel.types.ts";
  import { t } from "@/lib/runes/i18n.svelte";
  import ImageStrip from "@/transcript/images.svelte";
  import ContextGroup from "@/transcript/tool-card-context-group.svelte";
  import PartView from "@/transcript/timeline-part-view.svelte";
  import { resultOf } from "@/transcript/timeline.ts";
  import { timelineKey } from "@/transcript/timeline.ts";
  import VirtualTimeline from "@/transcript/virtual-timeline.svelte";
  import { timeline, type TimelineItem } from "@web/store.ts";
  import { TuiTranscript } from "./tui-transcript.svelte.ts";

  /** The read-only Transcript side panel of a TUI Session (GH-7 plan §2.6, DESIGN §9): request/reply pages from the
   *  transcript file, the images of human prompts, and the shared timeline renderers. It has no composer, no permission
   *  buttons and no SDK subscription: the terminal owns the conversation (C1/C13). `tick` is the transcript.changed counter;
   *  a change refetches and merges. On a phone it overlays the terminal (the parent positions it). */
  interface Props {
    client: Client;
    sessionId: string;
    /** `app.conn.transcriptTicks[sessionId]`; 0 before the first change. */
    tick: number;
  }
  let { client, sessionId, tick }: Props = $props();
  const store = new TuiTranscript();
  const view = $derived(store.view);
  // Load on mount and on every transcript.changed; a tick after the first merges (the user may have scrolled up).
  let loadedKey = "";
  $effect(() => {
    const key = `${sessionId}:${tick}`;
    if (key === loadedKey) return;
    loadedKey = key;
    void store.load(client, sessionId, { merge: tick > 0 });
  });
</script>

{#snippet renderRow(item: TimelineItem)}
  {#if item.kind === "part"}
    <PartView part={item.part} {view} />
  {:else}
    <ContextGroup calls={item.calls} result={(c) => resultOf(view, c)} />
  {/if}
{/snippet}

<aside class="flex h-full min-h-0 flex-col border-l bg-background" data-testid="tui-transcript-panel">
  <header class="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-sm">
    <span class="font-medium">{t("tui.transcript")}</span>
    {#if store.title}
      <span class="min-w-0 truncate text-muted-foreground" title={store.title} data-testid="tui-transcript-title">{store.title}</span>
    {/if}
    <span class="ml-auto text-xs text-muted-foreground" data-testid="tui-transcript-count">{store.parts.length}</span>
  </header>
  <div class="flex min-h-0 flex-1 flex-col">
    {#if !store.parts.length}
      <p class="p-4 text-xs text-muted-foreground" data-testid="tui-transcript-unavailable">
        {store.loading ? t("tui.transcript.loading") : t("tui.transcript.unavailable")}
      </p>
    {:else}
      {#if store.images.length}
        <div class="shrink-0 border-b px-3 py-2" data-testid="tui-transcript-images">
          <ImageStrip images={store.images} />
        </div>
      {/if}
      {#if store.error}
        <p class="px-3 py-1 text-xs text-destructive" data-testid="tui-transcript-error">{t("tui.transcript.unavailable")}</p>
      {/if}
      <div class="min-h-0 flex-1">
        <VirtualTimeline
          items={timeline(view)}
          itemKey={timelineKey}
          renderItem={renderRow}
          onReachTop={store.older ? () => void store.olderPage(client) : undefined}
          loadingOlder={store.loadingOlder}
        />
      </div>
    {/if}
  </div>
</aside>
