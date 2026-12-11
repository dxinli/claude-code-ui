// The read-only transcript timeline (GH-7 plan §2.5, C5, C2): JSONL → the protocol's parts through the same adapter the
// restore path uses, paged by part id, with the first human prompt as the title. It only stats and reads: the injected
// `mainOf` reads the transcript (the daemon's readTranscript), and this module never writes, moves or deletes it.
import { statSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  createAdapter,
  omitMedia,
  omittedImage,
  TUI_TRANSCRIPT_IMAGE_BUDGET,
  TUI_TRANSCRIPT_IMAGE_INLINE_MAX,
  TUI_TRANSCRIPT_PARTS,
  TUI_TRANSCRIPT_PARTS_MAX,
  type Part,
  type TuiTranscriptResult,
} from "@claude-ui/protocol";

/** One transcript to read: its path (cache key and stat), and the daemon reader's session id and cwd. */
export type TimelineRef = { file: string; id: string; cwd: string };

export type TimelineReaderOptions = {
  /** The daemon's transcript read (main chain only); `readTranscript(ref.id, ref.cwd).then((t) => t.main)`. */
  mainOf: (ref: TimelineRef) => Promise<readonly unknown[]>;
};

export type TimelineReader = {
  /** The newest page, or the page before `before` (the oldest part id the client holds). Throws `bad_request`. */
  page(ref: TimelineRef, o?: { before?: string; limit?: number }): Promise<TuiTranscriptResult>;
  /** The derived title (first human prompt), or undefined. */
  title(ref: TimelineRef): Promise<string | undefined>;
  /** Drops the cache of one transcript (a /clear adopted a new path) or all of it (close). */
  drop(file?: string): void;
};

type CacheEntry = { stamp: string; parts: Part[]; title?: string };

/** The cache cap (LRU by insertion order): a handful of open sessions, never every transcript ever seen. */
const CACHE_MAX = 16;
/** The derived title cap (the plan: 80 chars). */
export const TUI_TITLE_MAX = 80;
/** Transcript user text that is not a human prompt: a slash command, an injected system block, an interrupt notice. */
const NOT_PROMPT = /^(\/|<|\[Request interrupted)/;

const badRequest = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

/** Parts deduped by id, keeping the first position but the last value (the adapter re-emits a tool call on status change). */
const dedupe = (parts: Part[]): Part[] => {
  const at = new Map<string, number>();
  const out: Part[] = [];
  for (const part of parts) {
    const i = at.get(part.id);
    if (i === undefined) {
      at.set(part.id, out.length);
      out.push(part);
    } else out[i] = part;
  }
  return out;
};

/** The first non-empty human prompt: first line, whitespace-collapsed, capped. Only the TITLE skips injected system blocks
 *  and slash commands; the panel still shows those user_text parts (a command echo is part of the history). */
function titleOf(parts: Part[]): string | undefined {
  for (const part of parts) {
    if (part.type !== "user_text") continue;
    const text = part.text.trim();
    if (!text || NOT_PROMPT.test(text)) continue;
    const line = text.split("\n")[0]!.replace(/\s+/g, " ").trim();
    return line.length > TUI_TITLE_MAX ? line.slice(0, TUI_TITLE_MAX) : line;
  }
  return undefined;
}

/** A data URL's media type and decoded byte count, or undefined when it is not one. */
const dataUrl = (src: string) => {
  const m = /^data:([^;,]+);base64,/.exec(src);
  return m ? { mediaType: m[1]!, bytes: Math.floor(((src.length - m[0].length) * 3) / 4) } : undefined;
};

/** One page's media trim: user_text images beyond the inline/budget caps become omitted markers; tool results go through
 *  omitMedia. The budget is per page, so a page never carries more than TUI_TRANSCRIPT_IMAGE_BUDGET of base64. */
function trimPage(parts: Part[]): Part[] {
  let budget = TUI_TRANSCRIPT_IMAGE_BUDGET;
  return parts.map((part) => {
    if (part.type === "tool_result") return omitMedia(part);
    if (part.type !== "user_text" || !part.images.length) return part;
    let changed = false;
    const images = part.images.map((src) => {
      const data = dataUrl(src);
      if (!data) return src;
      if (src.length > TUI_TRANSCRIPT_IMAGE_INLINE_MAX || src.length > budget) {
        changed = true;
        return omittedImage(data.mediaType, data.bytes);
      }
      budget -= src.length;
      return src;
    });
    return changed ? { ...part, images } : part;
  });
}

/** The timeline reader: a stamp-keyed cache over the adapter, paged by part id. One instance per manager. */
export function createTimelineReader({ mainOf }: TimelineReaderOptions): TimelineReader {
  const cache = new Map<string, CacheEntry>();

  const load = async (ref: TimelineRef): Promise<CacheEntry> => {
    let stamp: string;
    try {
      const st = statSync(ref.file);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      return { stamp: "", parts: [] }; // missing: an empty page, no title; never a throw to the client
    }
    const hit = cache.get(ref.file);
    if (hit?.stamp === stamp) {
      cache.delete(ref.file);
      cache.set(ref.file, hit); // touch (LRU)
      return hit;
    }
    let main: readonly unknown[] = [];
    let failed = false;
    try {
      main = await mainOf(ref);
    } catch {
      // A read failure is an empty page; the UI shows "transcript unavailable". Not cached: the next request retries.
      failed = true;
    }
    const adapter = createAdapter();
    const converted: Part[] = [];
    for (const message of main) {
      try {
        converted.push(...adapter.convert(message as SDKMessage));
      } catch {
        // One unparsable message does not lose the rest of the transcript.
      }
    }
    const parts = dedupe(converted);
    if (failed) return { stamp: "", parts: [] };
    const title = titleOf(parts);
    const entry: CacheEntry = { stamp, parts, ...(title !== undefined ? { title } : {}) };
    cache.set(ref.file, entry);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return entry;
  };

  const page = async (ref: TimelineRef, o: { before?: string; limit?: number } = {}): Promise<TuiTranscriptResult> => {
    const limit = o.limit ?? TUI_TRANSCRIPT_PARTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > TUI_TRANSCRIPT_PARTS_MAX) throw badRequest(`limit must be 1..${TUI_TRANSCRIPT_PARTS_MAX}`);
    if (o.before !== undefined && typeof o.before !== "string") throw badRequest("before must be a part id");
    const { parts, title } = await load(ref);
    let end = parts.length;
    if (o.before !== undefined) {
      const at = parts.findIndex((p) => p.id === o.before);
      if (at < 0) throw badRequest(`unknown part id: ${o.before}`);
      end = at;
    }
    const start = Math.max(0, end - limit);
    const sliced = parts.slice(start, end);
    if (!sliced.length) return { parts: [], transcriptId: ref.id, ...(title !== undefined ? { title } : {}) };
    const older = start > 0 ? sliced[0]!.id : undefined;
    return { parts: trimPage(sliced), transcriptId: ref.id, ...(older !== undefined && { older }), ...(title !== undefined ? { title } : {}) };
  };

  return {
    page,
    title: async (ref) => (await load(ref)).title,
    drop: (file) => (file === undefined ? cache.clear() : void cache.delete(file)),
  };
}
