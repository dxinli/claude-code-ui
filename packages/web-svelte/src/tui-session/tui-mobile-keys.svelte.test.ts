// @module-tag user-visible
import { mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import TuiMobileKeys from "./tui-mobile-keys.svelte";

// The phone key bar (R4/Q4): each key sends exactly the byte sequence the Claude Code TUI expects through the pane's one
// input path; Ctrl+C copies a selection and interrupts without one; the Ctrl latch marks itself for screen readers.

const key = (el: ParentNode, id: string) => el.querySelector<HTMLButtonElement>(`[data-testid="tui-key-${id}"]`)!;
const press = (el: ParentNode, id: string) => key(el, id).click();

const render = (props: { onKey: (s: string) => void; hasSelection?: () => boolean; copySelection?: () => void; ctrl?: boolean; onCtrl?: (on: boolean) => void }) => {
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(TuiMobileKeys, { target, props });
  return { target, done: () => unmount(app) };
};

describe("the TUI key bar", () => {
  it("sends Esc, Tab and the arrows as the TUI's own byte sequences", () => {
    const sent: string[] = [];
    const r = render({ onKey: (s) => sent.push(s) });
    for (const id of ["esc", "tab", "up", "left", "down", "right"]) press(r.target, id);
    expect(sent).toEqual(["\x1b", "\t", "\x1b[A", "\x1b[D", "\x1b[B", "\x1b[C"]);
    r.done();
  });

  it("Ctrl+C copies when there is a selection and interrupts (^C) without one", () => {
    const sent: string[] = [];
    const copy = vi.fn();
    const plain = render({ onKey: (s) => sent.push(s), hasSelection: () => false, copySelection: copy });
    press(plain.target, "ctrl-c");
    expect(sent).toEqual(["\x03"]);
    expect(copy).not.toHaveBeenCalled();
    plain.done();

    const picked = render({ onKey: (s) => sent.push(s), hasSelection: () => true, copySelection: copy });
    press(picked.target, "ctrl-c");
    expect(copy).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(["\x03"]);
    picked.done();
  });

  it("at 390px the bar is a contract that cannot widen the page and keeps 44px targets (Q4)", () => {
    const r = render({ onKey: () => {} });
    const bar = r.target.querySelector<HTMLElement>('[data-testid="tui-mobile-keys"]')!;
    expect(bar.getAttribute("role")).toBe("toolbar");
    // It scrolls its own keys and never the page; below md only; it never grows wider than its column.
    for (const c of ["overflow-x-auto", "md:hidden", "max-w-full", "min-w-0"]) expect(bar.classList.contains(c), c).toBe(true);
    const buttons = [...bar.querySelectorAll("button")];
    expect(buttons.length).toBe(8); // Esc, Tab, 4 arrows, Ctrl, ^C
    for (const b of buttons) expect(b.classList.contains("min-w-11"), b.getAttribute("data-testid") ?? "").toBe(true);
    r.done();
  });

  it("the Ctrl key is a latch: it reports the toggle and shows its pressed state", () => {
    const states: boolean[] = [];
    const r = render({ onKey: () => {}, ctrl: true, onCtrl: (on) => states.push(on) });
    expect(key(r.target, "ctrl").getAttribute("aria-pressed")).toBe("true");
    press(r.target, "ctrl");
    expect(states).toEqual([false]);
    r.done();
  });

  it("any key pressed while the latch is armed clears it: only Ctrl+C keeps the copy-vs-interrupt rule (review nit)", () => {
    let cleared = 0;
    const sent: string[] = [];
    const copy = vi.fn();
    const picked = render({ onKey: (s) => sent.push(s), ctrl: true, onCtrl: () => cleared++, hasSelection: () => true, copySelection: copy });
    press(picked.target, "esc");
    expect(sent).toEqual(["\x1b"]);
    expect(cleared).toBe(1);
    // Ctrl+C is a control byte of its own: it copies/interrupts and never leaves the latch armed for the next letter.
    press(picked.target, "ctrl-c");
    expect(copy).toHaveBeenCalledTimes(1);
    expect(cleared).toBe(2);
    picked.done();
  });
});

afterEach(() => (document.body.innerHTML = ""));
