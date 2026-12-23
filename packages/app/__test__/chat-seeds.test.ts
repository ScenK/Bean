// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { MindItem } from "@bean/core";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { homeSubLabel, isQuietHours, replyCrossed } from "../src/renderer/components/chat/seeds.js";

const seed = (id: string, over: Partial<MindItem> = {}): MindItem => ({
  id, topicKey: id, text: `seed ${id}`, status: "active", version: 1, createdAt: "2026-11-27T10:00:00.000Z", updatedAt: "2026-11-27T10:00:00.000Z", ...over,
});

describe("seeds helpers (#1159)", () => {
  it("labels the Home row by active seeds only, and only when enabled", () => {
    expect(homeSubLabel({ enabled: true, items: [seed("a"), seed("b"), seed("c", { status: "done" })], planting: [] })).toBe("Watching 2 seeds");
    expect(homeSubLabel({ enabled: true, items: [seed("a")], planting: [] })).toBe("Watching 1 seed");
    expect(homeSubLabel({ enabled: true, items: [], planting: [] })).toBe("Superagent");
    expect(homeSubLabel({ enabled: false, items: [seed("a")], planting: [] })).toBe("Superagent");
  });

  it("a reply-crossed seed is a done one the pulse wrote last, not yet seen at that version", () => {
    const t = "2026-11-27T11:00:00.000Z";
    const byPulse = seed("p", { status: "done", version: 2, updatedAt: t, reconciledAt: t });
    const byOwner = seed("o", { status: "done", version: 2, updatedAt: t, reconciledAt: "2026-11-27T10:00:00.000Z" });
    const expired = seed("e", { status: "expired", version: 2, updatedAt: t, reconciledAt: t });
    expect(replyCrossed([byPulse, byOwner, expired], new Set())).toEqual([byPulse]);
    expect(replyCrossed([byPulse], new Set(["p:2"]))).toEqual([]);
  });

  it("quiet hours are 22:00–07:00 local", () => {
    expect(isQuietHours(new Date(2026, 10, 27, 22, 0))).toBe(true);
    expect(isQuietHours(new Date(2026, 10, 27, 6, 59))).toBe(true);
    expect(isQuietHours(new Date(2026, 10, 27, 7, 0))).toBe(false);
  });
});

describe("Home Seeds (#1159)", () => {
  const HOME = "4f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let dial = "medium";
  let list: MindItem[] = [];
  const now = new Date().toISOString();
  const pulse = { id: "c1", sprout: "Bean", body: "Your **flight** moved.", createdAt: now, kind: "pulse" };

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const openHome = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open"));
  };
  const chip = (): Element | null => shownChat().querySelector(".bean-seeds-chip");

  beforeEach(() => {
    dial = "medium";
    list = [seed("a", { sourceSprout: "Flights", sourceStartedAt: "2026-11-27T09:00:00.000Z" }), seed("b")];
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "ok", model: "m" })),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString(), home: true })),
      chatThreadGet: vi.fn(async () => ({ id: HOME, title: "Home", items: [], noteSlug: null, home: { posts: [pulse] } })),
      homePending: vi.fn(async () => 0),
      chatMainSince: vi.fn(async () => ({ rows: [], cursor: 0, trimmed: false })),
      getConfig: vi.fn(async () => ({ proactivity: dial })),
      listSeeds: vi.fn(async () => list),
      routinesList: vi.fn(async () => []),
      resolveSeed: vi.fn(async (id: string, status: string, version: number) => ({ ...list.find((s) => s.id === id)!, status, version: version + 1 })),
      undoSeed: vi.fn(async (id: string, version: number) => ({ ...list.find((s) => s.id === id)!, status: "active", version: version + 1 })),
      editSeed: vi.fn(async (id: string, text: string, version: number) => ({ ...list.find((s) => s.id === id)!, text, version: version + 1 })),
      openComponent: vi.fn(async () => {}),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? () => {} : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("renders a check-in as Bean's bubble whose caption opens Seeds; chip and sidebar show the count", async () => {
    await openHome();
    const bubble = shownChat().querySelector(".bean-pulse")!;
    expect(bubble.querySelector("strong")?.textContent).toBe("flight");
    expect(shownChat().querySelector(".bean-post-head")).toBeNull(); // no "🌱 Bean ·" sprout head
    expect(shownChat().textContent).not.toContain("While you were away");
    expect(chip()?.textContent).toBe("Seeds · 2");
    expect(root.querySelector(".bean-chat-sidebar-home-sub")?.textContent).toBe("Watching 2 seeds");
    expect(bean.listSeeds).toHaveBeenCalled();

    await click(bubble.querySelector("button.bean-pulse-caption"));
    expect(bubble.querySelector(".bean-pulse-caption")?.textContent).toMatch(/^Bean noticed · /);
    const pop = shownChat().querySelector(".bean-seeds-pop")!;
    expect(pop.querySelectorAll(".bean-seed")).toHaveLength(2);

    // The source chip opens the run in the Dashboard.
    await click(pop.querySelector(".bean-seed-source"));
    expect(bean.openComponent).toHaveBeenCalledWith("dashboard", { routine: "Flights", startedAt: "2026-11-27T09:00:00.000Z" });
  });

  it("lists every awake seed, past ten too (#1654)", async () => {
    list = Array.from({ length: 12 }, (_, i) => seed(`s${i}`));
    await openHome();
    await click(chip());
    expect(shownChat().querySelectorAll(".bean-seeds-pop .bean-seed")).toHaveLength(12);
  });

  it("Done strikes through with an Undo toast; Let it go takes a one-tap reason", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openHome();
      await click(chip());
      await click(shownChat().querySelector('[aria-label="Done: seed a"]'));
      expect(bean.resolveSeed).toHaveBeenCalledWith("a", "done", 1);
      expect(shownChat().querySelector(".bean-seed--fading")?.textContent).toBe("seed a");
      expect(shownChat().querySelector(".bean-seeds-toast")?.textContent).toContain("Crossed off · Undo");
      await act(async () => { vi.advanceTimersByTime(2100); });
      expect(shownChat().querySelector(".bean-seed--fading")).toBeNull();
      await click(shownChat().querySelector(".bean-seeds-toast .bean-seed-link"));
      expect(bean.undoSeed).toHaveBeenCalledWith("a", 2);

      await click(shownChat().querySelector('[aria-label="Let it go: seed b"]'));
      expect(bean.resolveSeed).toHaveBeenCalledTimes(1); // a reason row first, nothing sent yet
      const wrong = [...shownChat().querySelectorAll(".bean-seed-reasons button")].find((b) => b.textContent === "That's wrong");
      await click(wrong);
      expect(bean.resolveSeed).toHaveBeenLastCalledWith("b", "dismissed", 1, "wrong");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Discuss stages a Seed quote (#1327), never the typed text; Esc clears it; a changed seed shows the host's message", async () => {
    list[0] = { ...list[0]!, excerpt: "AA123 now 9:40" };
    await openHome();
    await click(chip());
    await click(shownChat().querySelector(".bean-seed-body"));
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    expect(ta.value).toBe("");
    expect(document.activeElement).toBe(ta);
    expect(shownChat().querySelector(".bean-seeds-pop")).toBeNull();
    expect(bean.chat).not.toHaveBeenCalled();
    const strip = shownChat().querySelector(".bean-quote-draft")!;
    expect(strip.textContent).toContain("🌱 About a seed");
    expect(strip.textContent).toContain("seed a");
    const body = strip.querySelector<HTMLButtonElement>(".bean-quote-draft-body")!;
    expect(body.disabled).toBe(true);
    expect(body.hasAttribute("title")).toBe(false);

    // Esc clears it, focus stays in the composer.
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(shownChat().querySelector(".bean-quote-draft")).toBeNull();
    expect(document.activeElement).toBe(ta);

    // Sent: `message` is only the typed words; the seed and its evidence ride as the framed quote turn.
    await click(chip());
    await click(shownChat().querySelector(".bean-seed-body"));
    ta.value = "any update?";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    const req = bean.chat!.mock.calls[0]![0] as { message: string; history: Array<{ content: string }>; delta?: Array<{ content: string; display?: string }> };
    expect(req.message).toBe("any update?");
    const framed = [...(req.delta ?? []), ...req.history].find((t) => t.content.includes("Seed"))!;
    expect(framed.content.split("\n").slice(1)).toEqual(["> seed a", "> ", "> AA123 now 9:40"]);
    if (req.delta) expect(req.delta.at(-1)!.display).toBe("> ↩️ **About a seed**\n> seed a");
    const sent = shownChat().querySelector(".bean-quote")!;
    expect(sent.textContent).toBe("About seed: 🌱 About a seedseed a");
    expect((sent as HTMLButtonElement).disabled).toBe(true);

    bean.resolveSeed!.mockRejectedValueOnce(new Error("Error invoking remote method 'bean:resolve-seed': Error: That seed just changed — have another look."));
    await click(chip());
    await click(shownChat().querySelector('[aria-label="Done: seed a"]'));
    expect(shownChat().querySelector(".bean-seeds-error")?.textContent).toBe("That seed just changed — have another look.");
  });

  it("✎ edits a seed inline (#1372): Enter saves with no model turn, Esc cancels, a refused save keeps the draft", async () => {
    await openHome();
    await click(chip());
    const input = (): HTMLInputElement | null => shownChat().querySelector<HTMLInputElement>('input[aria-label="Edit seed"]');
    const type = async (v: string): Promise<void> => {
      await act(async () => { input()!.value = v; input()!.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    const key = async (k: string): Promise<void> => {
      await act(async () => { input()!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
      await flush();
    };

    // Esc cancels the edit, not the popover.
    await click(shownChat().querySelector('[aria-label="Edit: seed a"]'));
    expect(input()?.value).toBe("seed a");
    expect(input()?.maxLength).toBe(300);
    await type("nope");
    await key("Escape");
    expect(input()).toBeNull();
    expect(shownChat().querySelector(".bean-seeds-pop")).toBeTruthy();
    expect(bean.editSeed).not.toHaveBeenCalled();

    // Enter saves in place; while it's pending the input is read-only and a second Enter sends nothing.
    await click(shownChat().querySelector('[aria-label="Edit: seed a"]'));
    await type("AA123 moved to 9:40");
    list[0] = { ...list[0]!, text: "AA123 moved to 9:40", version: 2 };
    let land!: () => void;
    bean.editSeed!.mockImplementationOnce(async () => { await new Promise<void>((r) => { land = r; }); return list[0]; });
    await act(async () => { input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(input()?.readOnly).toBe(true);
    await key("Enter");
    expect(bean.editSeed).toHaveBeenCalledTimes(1);
    await act(async () => { land(); });
    await flush();
    expect(bean.editSeed).toHaveBeenCalledWith("a", "AA123 moved to 9:40", 1);
    expect(input()).toBeNull();
    expect(shownChat().querySelector(".bean-seed-body")?.textContent).toBe("AA123 moved to 9:40");
    expect(bean.chat).not.toHaveBeenCalled();

    // The pulse reworded it meanwhile: refused, the draft stays, the newer wording shows; Enter again saves on purpose.
    await click(shownChat().querySelector('[aria-label="Edit: seed b"]'));
    await type("mine");
    bean.editSeed!.mockRejectedValueOnce(new Error("Error invoking remote method 'bean:edit-seed': Error: That seed just changed — have another look."));
    list[1] = { ...list[1]!, text: "pulse words", version: 2 };
    await key("Enter");
    expect(shownChat().querySelector(".bean-seeds-error")?.textContent).toBe("That seed just changed — have another look.");
    expect(input()?.value).toBe("mine");
    expect(shownChat().textContent).toContain("Now reads: “pulse words”");
    list[1] = { ...list[1]!, text: "mine", version: 3 };
    await key("Enter");
    expect(bean.editSeed).toHaveBeenLastCalledWith("b", "mine", 2);
    expect(input()).toBeNull();

    // Closed meanwhile: the row leaves the list but the draft is kept.
    expect(shownChat().textContent).toContain("mine");
    await click(shownChat().querySelector('[aria-label="Edit: mine"]'));
    await type("too late");
    bean.editSeed!.mockResolvedValueOnce(undefined);
    list = [list[0]!, { ...list[1]!, status: "done", version: 9 }];
    await key("Enter");
    expect(shownChat().querySelector(".bean-seeds-error")?.textContent).toBe("That seed was already closed.");
    expect(shownChat().textContent).toContain("too late");
    expect(shownChat().textContent).toContain("Your wording is kept here");
    expect(shownChat().textContent).toContain("Closed meanwhile — it read “mine”");

    // Undo is explicit; the restored seed reopens the editor with the draft, and Enter saves at its new version.
    list = [list[0]!, { ...list[1]!, status: "active", version: 10 }];
    await click([...shownChat().querySelectorAll(".bean-seed-link")].find((b) => b.textContent === "Undo"));
    expect(bean.undoSeed).toHaveBeenCalledWith("b", 9);
    expect(input()?.value).toBe("too late");
    await key("Enter");
    expect(bean.editSeed).toHaveBeenLastCalledWith("b", "too late", 10);
    expect(input()).toBeNull();
  });

  it("empty: the invitation and Choose sprouts…; a reply-crossed seed shows once with Undo", async () => {
    const t = "2026-11-27T11:00:00.000Z";
    list = [seed("r", { status: "done", version: 3, updatedAt: t, reconciledAt: t })];
    await openHome();
    expect(chip()?.textContent).toBe("Seeds");
    expect(root.querySelector(".bean-chat-sidebar-home-sub")?.textContent).toBe("Superagent");
    await click(chip());
    expect(shownChat().querySelector(".bean-seed--crossed")?.textContent).toContain("Crossed off from your reply · Undo");
    await click(shownChat().querySelector(".bean-seed--crossed .bean-seed-link"));
    expect(bean.undoSeed).toHaveBeenCalledWith("r", 3);

    list = [];
    await click(chip()); // close
    await click(chip()); // reopen: shown once only
    expect(shownChat().querySelector(".bean-seed--crossed")).toBeNull();
    expect(shownChat().querySelector(".bean-seeds-empty")?.textContent).toContain("No seeds yet.");
    await click([...shownChat().querySelectorAll(".bean-seeds-empty button")].find((b) => b.textContent === "Choose sprouts…"));
    expect(bean.openComponent).toHaveBeenCalledWith("routines");
  });

  it("empty with a sprout already opted in: says it's waiting, no longer asks to choose", async () => {
    list = [];
    bean.routinesList = vi.fn(async () => [{ name: "Flights", feedBrain: true }, { name: "Other" }]);
    await openHome();
    await click(chip());
    const empty = shownChat().querySelector(".bean-seeds-empty")!;
    expect(empty.textContent).toContain("after the next run of Flights");
    expect([...empty.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sprouts…"]);
  });

  it("dial off: no chip, no popover from the caption, plain sidebar label", async () => {
    dial = "off";
    await openHome();
    expect(chip()).toBeNull();
    expect(shownChat().querySelector("button.bean-pulse-caption")).toBeNull();
    expect(shownChat().querySelector(".bean-pulse-caption")?.textContent).toMatch(/^Bean noticed · /);
    expect(root.querySelector(".bean-chat-sidebar-home-sub")?.textContent).toBe("Superagent");
    expect(bean.listSeeds).not.toHaveBeenCalled();
  });
});
