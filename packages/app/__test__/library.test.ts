// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { WorkListFilter, WorkPage, WorkRow } from "@bean/core";
import { closedBy } from "../src/renderer/components/dashboard/desk.js";
import { addPage, cardImage, cardLine, emptyText, hiddenText } from "../src/renderer/components/dashboard/library.js";
import { LibraryView } from "../src/renderer/components/dashboard/LibraryView.js";
import type { Desk } from "../src/renderer/components/dashboard/use-desk.js";

const at = (d: number): string => new Date(2026, 11, d, 12).toISOString();
const work = (id: string, extra: Partial<WorkRow> = {}): WorkRow => ({
  id, title: id, state: "closed", closeReason: "accepted", openChildren: [], createdAt: at(20), updatedAt: at(27), closedAt: at(27), ...extra,
});
const page = (items: WorkRow[], extra: Partial<WorkPage> = {}): WorkPage => ({ items, waiting: [], queued: [], undeclared: [], hidden: 0, bytes: 0, ...extra });

describe("Library text (#1789)", () => {
  it("a card says when, where and how it closed, and its size only when sorted by it", () => {
    expect((["accepted", "read", "auto", "dismissed", "replaced"] as const).map((closeReason) => closedBy(work("a", { closeReason })))).toEqual([
      "You accepted it", "You read it", "Closed by itself", "Closed without finishing", "Replaced by Dec 27's · not read",
    ]);
    const w = work("a", { project: "Bean", bytes: 412 * 1024 * 1024 });
    expect(cardLine(w, false)).toBe("Dec 27 · Bean · You accepted it");
    expect(cardLine(w, true)).toBe("Dec 27 · Bean · You accepted it · 412 MB");
    expect(cardLine(work("a", { closeReason: "replaced", leg: { id: "l", startedAt: at(20), finishedAt: at(20) } }), true)).toBe("Dec 20 · No project · Replaced by Dec 27's · not read");
  });

  it("only an image up to 1 MB is loaded for a card", () => {
    expect([1024 * 1024, 1024 * 1024 + 1].map((bytes) => cardImage(work("a", { thumb: { fileId: "f", bytes } })))).toEqual(["f", undefined]);
  });

  it("an empty list says why, and the hidden count reads as a sentence", () => {
    expect(emptyText({})).toEqual({ text: "Finished work is kept here." });
    expect(emptyText({ q: "x", project: "Atlas" })).toEqual({ text: 'Nothing matches "x" in Atlas.', all: "Search all projects" });
    expect(emptyText({ q: "x" })).toEqual({ text: 'Nothing matches "x".' });
    expect(emptyText({ kind: "reports", project: "Atlas" })).toEqual({ text: 'Nothing under "Reports" in Atlas.', all: "Show all projects" });
    expect([hiddenText(720), hiddenText(1)]).toEqual(["720 with no ending set are hidden.", "1 with no ending set is hidden."]);
  });

  it("a page that repeats a work adds it once, and the newest page's counts stand", () => {
    const got = addPage(addPage(undefined, {}, page([work("a"), work("b")], { next: "1", hidden: 1 })), {}, page([work("b"), work("c")], { hidden: 2 }));
    expect([got.pages, got.page.items.map((w) => w.id), got.page.hidden, got.page.next]).toEqual([2, ["a", "b", "c"], 2, undefined]);
  });
});

describe("Library view (#1789)", () => {
  let root: HTMLElement;
  let asked: [WorkListFilter, string | undefined][];
  let answer: (filter: WorkListFilter, cursor?: string) => Promise<WorkPage>;
  let files: { id: string; done: (missing?: true) => void }[];
  let opened: string[];
  /** What is observed, and its callback. */
  let watched: Map<Element, (on: boolean) => void>;
  const flush = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(250); }); };
  const desk = { support: "yes", projects: [{ name: "Bean" }] } as unknown as Desk;
  let props: { project: string | undefined; hidden: boolean };
  const draw = async (more: Partial<typeof props> = {}): Promise<void> => {
    props = { ...props, ...more };
    act(() => render(h(LibraryView, { desk, ...props, showAll: () => void draw({ project: undefined }), open: (id: string) => opened.push(id) }), root));
    await flush();
  };
  const cards = (): string[] => [...root.querySelectorAll<HTMLElement>("[data-work]")].map((c) => c.dataset.work!);
  const button = (name: string): HTMLButtonElement => [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
  const click = async (name: string): Promise<void> => { act(() => button(name).click()); await flush(); };
  const type = async (value: string): Promise<void> => {
    const input = root.querySelector("input")!;
    act(() => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
  };
  const see = async (el: Element, on = true): Promise<void> => { act(() => watched.get(el)!(on)); await flush(); };

  beforeEach(() => {
    vi.useFakeTimers();
    asked = []; files = []; opened = []; watched = new Map(); props = { project: undefined, hidden: false };
    answer = async () => page([]);
    vi.stubGlobal("IntersectionObserver", class {
      own: Element[] = [];
      constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
      observe(el: Element): void { this.own.push(el); watched.set(el, (isIntersecting) => this.cb([{ isIntersecting }])); }
      disconnect(): void { for (const el of this.own) watched.delete(el); }
    });
    vi.stubGlobal("bean", {
      workList: (filter: WorkListFilter, cursor?: string) => { asked.push([filter, cursor]); return answer(filter, cursor); },
      workFile: (_: string, id: string) => new Promise((ok) => { files.push({ id, done: (missing) => ok(missing ? { missing } : { mime: "image/png", data: "eA==" }) }); }),
    });
    root = document.createElement("div");
    document.body.append(root);
  });
  afterEach(() => {
    act(() => render(null, root));
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("asks the core for each filter, the search and the size order, and starts over from the first page", async () => {
    answer = async () => page([work("a")], { next: "n", hidden: 2, bytes: 412 * 1024 * 1024 });
    await draw({ project: "Bean" });
    for (const name of ["Accepted", "Reports", "Decisions", "Closed by itself", "Not finished", "All"]) await click(name);
    await type(" login ");
    await click("Largest first");
    await click("Show work with no ending set");
    const base = { section: "library", project: "Bean" };
    expect(asked).toEqual([
      [base, undefined], ...["accepted", "reports", "decisions", "auto", "unfinished"].map((kind) => [{ ...base, kind }, undefined]), [base, undefined],
      [{ ...base, q: "login" }, undefined], [{ ...base, q: "login", sort: "bytes" }, undefined], [{ ...base, q: "login", undeclared: true, sort: "bytes" }, undefined],
    ]);
    expect(root.textContent).toContain("Files: 412 MB");
    expect(document.contains(button("Hide work with no ending set"))).toBe(true);
  });

  it("reads on when its end comes into view, and an answer to an older filter is dropped", async () => {
    answer = async (_, cursor) => (cursor ? page([work("b")]) : page([work("a")], { next: "n1" }));
    await draw();
    expect(cards()).toEqual(["a"]);
    await see(button("Show more"));
    expect([cards(), asked.at(-1)![1], button("Show more")]).toEqual([["a", "b"], "n1", undefined]);

    let late: (p: WorkPage) => void = () => {};
    answer = (f) => (f.kind === "reports" ? new Promise((ok) => { late = ok; }) : Promise.resolve(page([work("c")])));
    await click("Reports");
    await click("Accepted");
    await act(async () => late(page([work("old")])));
    expect(cards()).toEqual(["c"]);
  });

  it("a page that fails keeps the cards; another filter's failure shows none of them", async () => {
    answer = async (_, cursor) => { if (cursor) throw new Error("busy"); return page([work("a")], { next: "n1" }); };
    await draw();
    await see(button("Show more"));
    expect([cards(), root.querySelector("[role=status]")!.textContent]).toEqual([["a"], "Couldn't read the Library: busy Retry"]);
    expect(asked).toHaveLength(2); // no loop
    answer = async () => { throw new Error("busy"); };
    await click("Reports");
    expect(cards()).toEqual([]);
  });

  it("nothing in this project offers all of them", async () => {
    await draw({ project: "Atlas" });
    await type("x");
    expect(root.querySelector("[role=status]")!.textContent).toBe('Nothing matches "x" in Atlas. Search all projects');
    await click("Search all projects");
    expect(asked.at(-1)![0]).toEqual({ section: "library", q: "x" });
  });

  it("loads images one at a time, only those in view, and never a video or a big image", async () => {
    const image = (id: string, bytes = 9) => work(id, { thumb: { fileId: `f-${id}`, bytes } });
    answer = async () => page([image("a"), image("b"), image("c"), image("big", 2_000_000), work("video", { video: true }), work("text", { summary: "Forty done." })]);
    await draw();
    const thumbs = [...root.querySelectorAll(".bean-desk-thumb")];
    expect(files).toEqual([]);
    expect(thumbs.map((t) => watched.has(t))).toEqual([true, true, true, false, false, false]);
    expect(thumbs.slice(4).map((t) => t.textContent)).toEqual(["▶ Video", "Forty done."]);
    for (const t of thumbs.slice(0, 3)) await see(t);
    await see(thumbs[1]!, false); // scrolled past before its turn
    expect(files.map((f) => f.id)).toEqual(["f-a"]);
    files[0]!.done();
    await flush();
    expect(files.map((f) => f.id)).toEqual(["f-a", "f-c"]);
    expect(thumbs[0]!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,eA==");
    files[1]!.done(true);
    await see(thumbs[1]!);
    expect(files.at(-1)!.id).toBe("f-b");
    files[2]!.done();
    await flush();
  });

  it("Back reads the pages it held again and returns to the card, or to the heading when the work was reopened", async () => {
    let rows = [work("a"), work("b")];
    answer = async (_, cursor) => (cursor ? page(rows.slice(1)) : page(rows.slice(0, 1), rows[1] ? { next: "n1" } : {}));
    await draw();
    await see(button("Show more"));
    const visit = async (id: string): Promise<void> => {
      const card = root.querySelector<HTMLElement>(`[data-work=${id}]`)!;
      act(() => { card.focus(); card.click(); });
      await draw({ hidden: true });
      act(() => (document.activeElement as HTMLElement).blur()); // a hidden element loses focus in a browser
    };
    await visit("b");
    expect(opened).toEqual(["b"]);
    const before = asked.length;
    await draw({ hidden: false });
    expect([cards(), asked.length - before, (document.activeElement as HTMLElement).dataset.work]).toEqual([["a", "b"], 2, "b"]);
    await visit("b");
    rows = [work("a")];
    await draw({ hidden: false });
    expect([cards(), document.activeElement!.textContent]).toEqual([["a"], "Library"]);
  });
});
