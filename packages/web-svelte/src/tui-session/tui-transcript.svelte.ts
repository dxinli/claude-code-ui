// The TUI Session's read-only transcript panel store (GH-7 plan §2.6): request/reply pages on the daemon's `tui.transcript`
// (the transcript file is the store), plus the merge rules for `transcript.changed` and older pages. No SDK session, no
// `session.subscribe`, no event feed: the panel only ever reads parts (C1/C2/C13).
import type { Part, TuiTranscriptResult } from "@claude-ui/protocol";
import { emptySession, type SessionView } from "@web/store.ts";
import type { Client } from "@/files/terminal-panel.types.ts";

/** Parts are whole and {id}-keyed; a page may repeat an id the newest page already carried. */
const merge = (base: Part[], extra: Part[]): Part[] => {
  if (!extra.length) return base;
  const at = new Map(base.map((p, i) => [p.id, i]));
  const out = base.slice();
  for (const part of extra) {
    const i = at.get(part.id);
    if (i === undefined) {
      at.set(part.id, out.length);
      out.push(part);
    } else out[i] = part;
  }
  return out;
};

export class TuiTranscript {
  /** Oldest first, deduped by id. */
  parts = $state<Part[]>([]);
  /** The oldest part id the client holds; `before` of the next older page, absent at the start. */
  older = $state<string | undefined>();
  title = $state<string | undefined>();
  error = $state<string | undefined>();
  loading = $state(false);
  loadingOlder = $state(false);
  /** The session this store currently holds; a tick for another session resets it. */
  sessionId = $state<string>();
  private seq = 0;

  /** A synthetic read-only view for the shared renderers: no daemon subscription, no actions. */
  get view(): SessionView {
    const view = emptySession();
    for (const part of this.parts) {
      view.parts.set(part.id, part);
      view.order.push(part.id);
    }
    return view;
  }

  /** Prompt images collected from every loaded user message (inline or omitted markers). */
  get images(): string[] {
    return this.parts.flatMap((p) => (p.type === "user_text" ? p.images : []));
  }

  /** The Claude Session ID of the loaded file (`TuiTranscriptResult.transcriptId`); a `/clear` changes it. */
  transcriptId = $state<string | undefined>();

  reset(sessionId?: string): void {
    this.sessionId = sessionId;
    this.transcriptId = undefined;
    this.parts = [];
    this.older = undefined;
    this.title = undefined;
    this.error = undefined;
    this.loading = false;
    this.loadingOlder = false;
    this.seq++;
  }

  private request(client: Client, before?: string): Promise<TuiTranscriptResult> {
    const sessionId = this.sessionId ?? "";
    return client.request<TuiTranscriptResult>({ type: "tui.transcript", sessionId, ...(before !== undefined && { before }) } as never);
  }

  /** The newest page; a transcript.changed refetch merges new ids without losing the pages the user already scrolled.
   *  A changed `transcriptId` (/clear) or a page that no longer touches what the client holds (the transcript grew past
   *  the page limit) resets to the newest page: paging back from there recovers the middle, whereas appending a
   *  non-contiguous page while keeping an old `older` loses it. */
  async load(client: Client, sessionId: string, o: { merge?: boolean } = {}): Promise<void> {
    if (!sessionId) return;
    if (this.sessionId !== sessionId) this.reset(sessionId);
    const seq = ++this.seq;
    this.loading = true;
    // A refetch supersedes an older-page request in flight; its seq guard drops the response.
    this.loadingOlder = false;
    this.error = undefined;
    try {
      const page = await this.request(client);
      if (seq !== this.seq) return;
      const idChanged = page.transcriptId !== undefined && this.transcriptId !== undefined && page.transcriptId !== this.transcriptId;
      const held = new Set(this.parts.map((p) => p.id));
      const overlaps = page.parts.some((p) => held.has(p.id));
      const fresh = idChanged || (o.merge === true && this.parts.length > 0 && page.parts.length > 0 && !overlaps);
      if (fresh || !o.merge || !this.parts.length) {
        this.parts = page.parts;
        this.older = page.older;
        this.title = page.title;
      } else {
        this.parts = merge(this.parts, page.parts);
        // Keep the oldest id the client already knows: pagination continues from there.
        if (this.older === undefined) this.older = page.older;
        if (page.title !== undefined) this.title = page.title;
      }
      this.transcriptId = page.transcriptId ?? this.transcriptId;
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = (e as Error).message;
    } finally {
      if (seq === this.seq) this.loading = false;
    }
  }

  /** One older page, prepended; `older` moves to its oldest part (absent when the start is reached). */
  async olderPage(client: Client): Promise<void> {
    if (!this.sessionId || !this.older || this.loadingOlder) return;
    const seq = this.seq;
    this.loadingOlder = true;
    try {
      const page = await this.request(client, this.older);
      if (seq !== this.seq) return;
      // The conversation changed while paging (/clear): start over from the new file's newest page.
      if (page.transcriptId !== undefined && this.transcriptId !== undefined && page.transcriptId !== this.transcriptId) {
        this.parts = page.parts;
        this.older = page.older;
        this.title = page.title;
        this.transcriptId = page.transcriptId;
        return;
      }
      this.parts = merge(page.parts, this.parts);
      this.older = page.older;
      if (page.title !== undefined) this.title = page.title;
      if (!page.parts.length) this.older = undefined; // a stale `before`: stop asking
    } catch (e) {
      if (seq === this.seq) this.error = (e as Error).message;
    } finally {
      if (seq === this.seq) this.loadingOlder = false;
    }
  }
}
