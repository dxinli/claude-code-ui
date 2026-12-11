// @module-tag user-visible
import { describe, expect, it, vi } from "vitest";
import type { Client } from "@/files/terminal-panel.types.ts";
import { TuiTranscript } from "./tui-transcript.svelte.ts";

// The TUI transcript store (GH-7 plan §2.6): request/reply pages from tui.transcript, the newest-page merge on
// transcript.changed, older pages prepended, prompt images collected, errors shown. No SDK subscription, no push.

const user = (id: string, text: string, images: string[] = []) => ({ type: "user_text" as const, id, text, images });
const assistant = (id: string, text: string) => ({ type: "assistant_text" as const, id, text, streaming: false });

const fake = (pages: Record<string, { parts: unknown[]; older?: string; title?: string; transcriptId?: string }>) => {
  const requests: { type: string; sessionId: string; before?: string }[] = [];
  const client = {
    request: vi.fn(async (m: { type: string; sessionId: string; before?: string }) => {
      requests.push(m);
      return pages[m.before ?? "newest"]!;
    }),
  } as unknown as Client;
  return { client, requests };
};

describe("TuiTranscript", () => {
  it("loads the newest page: parts, older, title and prompt images", async () => {
    const pages = { newest: { parts: [user("u1", "hi", ["data:image/png;base64,AAAA"]), assistant("a1", "hello")], older: "u1", title: "hi" } };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "a1"]);
    expect(store.older).toBe("u1");
    expect(store.title).toBe("hi");
    expect(store.images).toEqual(["data:image/png;base64,AAAA"]);
    expect(store.view.order).toEqual(["u1", "a1"]);
    expect(store.loading).toBe(false);
  });

  it("merges a transcript.changed refetch that overlaps the held page, without dropping pages the user already has", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = { newest: { parts: [user("u1", "one")], older: "u1", transcriptId: "A" } };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(store.transcriptId).toBe("A");
    // The daemon now answers a newer page that still carries u1; the client keeps u1's position and its older marker.
    pages.newest = { parts: [user("u1", "one"), user("u3", "three"), assistant("a3", "ok")], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "u3", "a3"]);
    expect(store.older).toBe("u1");
    // Re-emitted parts replace in place (same id, newer value).
    pages.newest = { parts: [{ ...user("u1", "one edited") }], older: "u1", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts[0]).toMatchObject({ id: "u1", text: "one edited" });
  });

  it("resets to the head when the file grew past the page limit (no non-contiguous append, paging recovers the middle)", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("p1", "1"), user("p2", "2")], older: "p1", transcriptId: "A" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    // > one page of new parts arrived: the newest page shares nothing with what the client holds.
    pages.newest = { parts: [user("p5", "5"), user("p6", "6")], older: "p5", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["p5", "p6"]);
    expect(store.older).toBe("p5"); // paging before p5 reaches p1..p4, so the middle is not lost
  });

  it("switches to the new conversation when transcriptId changes (/clear), instead of merging old and new", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; title?: string; transcriptId?: string }> = {
      newest: { parts: [user("o1", "old question"), assistant("o2", "old answer")], older: "o1", title: "old question", transcriptId: "OLD" },
    };
    const { client } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    pages.newest = { parts: [user("n1", "new question")], title: "new question", transcriptId: "NEW" };
    await store.load(client, "s1", { merge: true });
    expect(store.parts.map((p) => p.id)).toEqual(["n1"]);
    expect(store.older).toBeUndefined();
    expect(store.title).toBe("new question");
    expect(store.transcriptId).toBe("NEW");
  });

  it("clears loadingOlder when a transcript.changed refetch supersedes an older-page request", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string; transcriptId?: string }> = {
      newest: { parts: [user("u2", "two")], older: "u2", transcriptId: "A" },
    };
    const store = new TuiTranscript();
    const { client } = fake(pages);
    await store.load(client, "s1");
    let release: (v: unknown) => void = () => {};
    const oldRequest = (client as unknown as { request: (m: { before?: string }) => Promise<unknown> }).request;
    (client as unknown as { request: (m: { before?: string }) => Promise<unknown> }).request = (m) =>
      m.before ? new Promise((r) => (release = r)) : oldRequest(m);
    const paging = store.olderPage(client);
    expect(store.loadingOlder).toBe(true);
    pages.newest = { parts: [user("u2", "two")], older: "u2", transcriptId: "A" };
    await store.load(client, "s1", { merge: true });
    expect(store.loadingOlder).toBe(false);
    release({ parts: [], transcriptId: "A" });
    await paging;
    expect(store.loadingOlder).toBe(false);
  });

  it("prepends an older page and moves the marker; the start has no older", async () => {
    const pages: Record<string, { parts: unknown[]; older?: string }> = {
      newest: { parts: [user("u2", "two")], older: "u2" },
      u2: { parts: [user("u1", "one")] },
    };
    const { client, requests } = fake(pages);
    const store = new TuiTranscript();
    await store.load(client, "s1");
    await store.olderPage(client);
    expect(store.parts.map((p) => p.id)).toEqual(["u1", "u2"]);
    expect(store.older).toBeUndefined();
    expect(requests.map((r) => r.before)).toEqual([undefined, "u2"]);
    // Nothing more to ask for.
    await store.olderPage(client);
    expect(requests).toHaveLength(2);
  });

  it("a failed page sets the error and keeps the loaded parts; a session change resets", async () => {
    const { client } = fake({ newest: { parts: [user("u1", "one")] } });
    const store = new TuiTranscript();
    await store.load(client, "s1");
    (client as unknown as { request: () => Promise<unknown> }).request = vi.fn(async () => {
      throw new Error("disconnected");
    });
    await store.load(client, "s1");
    expect(store.error).toBe("disconnected");
    expect(store.parts).toHaveLength(1);
    await store.load(client, "s2").catch(() => {});
    expect(store.sessionId).toBe("s2");
    expect(store.parts).toEqual([]);
  });

  it("only ever requests tui.transcript (no session.subscribe, no event feed)", async () => {
    const { client, requests } = fake({ newest: { parts: [] } });
    const store = new TuiTranscript();
    await store.load(client, "s1");
    expect(requests.map((r) => r.type)).toEqual(["tui.transcript"]);
  });
});
