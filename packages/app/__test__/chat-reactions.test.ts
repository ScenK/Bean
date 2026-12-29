// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { normalizeForSave, postItem, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import { actionTook, offeredReactions, reactionRequest, validReactions, withReaction } from "../src/renderer/components/chat/reactions.js";

const reply = (over: Partial<Extract<ChatItem, { kind: "reply" }>> = {}): Extract<ChatItem, { kind: "reply" }> =>
  ({ kind: "reply", id: "r1", text: "Here's the plan", target: "desktop:t1:reply", ...over });
const seed = { seedId: "s1", seedVersion: 2 };

describe("reaction helpers (#1287)", () => {
  it("offers 👍❤️👎🌱 on Bean's reply, ✅ only on a single-Seed check-in, never 🌱 off the record", () => {
    expect(offeredReactions(reply(), false)).toEqual(["thumbs_up", "heart", "thumbs_down", "seedling"]);
    expect(offeredReactions(reply(), true)).toEqual(["thumbs_up", "heart", "thumbs_down"]);
    const pulse = postItem({ id: "p1", sprout: "Bean", body: "Dentist?", createdAt: "2026-12-06T10:00:00.000Z", kind: "pulse", seed });
    expect(offeredReactions(pulse, false)).toEqual(["thumbs_up", "heart", "thumbs_down", "seedling", "check"]);
    expect(offeredReactions(pulse, true)).toEqual(["thumbs_up", "heart", "thumbs_down", "check"]);
    const sprout = postItem({ id: "p2", sprout: "digest", body: "3 PRs", createdAt: "2026-12-06T10:00:00.000Z", seed });
    expect(sprout.seed).toBeUndefined();
    expect(offeredReactions(sprout, false)).not.toContain("check");
    for (const it of [reply(), pulse, sprout]) expect(offeredReactions(it, false)).not.toContain("alarm");
  });

  it("a fired reminder's Home post (#1345) offers ⏰ (and 🌱 on the record), no 👍❤️👎", () => {
    const reminder = postItem({ id: "p3", sprout: "Bean", body: "⏰ Call mum · due 15:00", createdAt: "2026-12-06T10:00:00.000Z", kind: "reminder" });
    expect(offeredReactions(reminder, false)).toEqual(["seedling", "alarm"]);
    expect(offeredReactions(reminder, true)).toEqual(["alarm"]);
    expect(validReactions(["alarm"])).toEqual(["alarm"]);
  });

  it("takes no reactions on a live agent's turn, a streaming reply, a pre-#1287 reply, or another kind", () => {
    for (const it of [reply({ agent: "claude" }), reply({ streaming: true }), reply({ target: undefined }), { kind: "user", id: "u", text: "hi" } as ChatItem]) {
      expect(offeredReactions(it, false)).toEqual([]);
    }
    expect(reactionRequest(reply({ agent: "bean" }))).toEqual({ messageId: "desktop:t1:reply", text: "Here's the plan" });
    expect(reactionRequest(postItem({ id: "p9", sprout: "s", body: "b", createdAt: "x" }))).toEqual({ messageId: "post:p9", text: "b" });
  });

  it("a Home DM row (#1309): Bean's takes 👍❤️👎🌱 by its seq, never ✅; owner, agent and status rows none", () => {
    const row = (role: "user" | "bean" | "agent" | "status"): ChatItem => ({ kind: "dm", id: `d-${role}`, seq: 7, via: "teams", role, text: "Dentist at 3." });
    expect(reactionRequest(row("bean"))).toEqual({ messageId: "main:7", text: "Dentist at 3." });
    expect(offeredReactions(row("bean"), false)).toEqual(["thumbs_up", "heart", "thumbs_down", "seedling"]);
    for (const role of ["user", "agent", "status"] as const) expect(offeredReactions(row(role), false), role).toEqual([]);
    const saved = normalizeForSave([{ ...row("bean"), reactions: ["heart", "shush"] } as unknown as ChatItem, { ...row("user"), reactions: ["heart"] }]);
    const back = restoreItems(JSON.parse(JSON.stringify(saved)));
    expect(back[0]).toMatchObject({ kind: "dm", seq: 7, reactions: ["heart"] });
    expect(back[1]).not.toHaveProperty("reactions");
  });

  it("keeps picks deduped and known; an action took on done or replay", () => {
    const on = withReaction(withReaction(reply(), "heart", true), "heart", true);
    expect(on.reactions).toEqual(["heart"]);
    expect(withReaction(on, "heart", false)).not.toHaveProperty("reactions");
    expect(validReactions(["seedling", "seedling", "brain", "shush", 3, "nope"])).toEqual(["seedling"]);
    expect(validReactions([])).toBeUndefined();
    expect(actionTook({ verb: "plant", done: true })).toBe(true);
    expect(actionTook({ ignored: "replay" })).toBe(true);
    expect(actionTook({ verb: "plant", done: false })).toBe(false);
    expect(actionTook({ ignored: "forbidden" })).toBe(false);
    expect(actionTook(undefined)).toBe(false);
  });

  it("a saved thread keeps a reply's target, a check-in's Seed and the picks; malformed ones are dropped", () => {
    const saved = normalizeForSave([
      reply({ reactions: ["thumbs_up", "seedling"] }),
      { ...postItem({ id: "p1", sprout: "Bean", body: "Dentist?", createdAt: "2026-12-06T10:00:00.000Z", kind: "pulse", seed }), reactions: ["check"] },
      { ...reply({ id: "r2" }), target: "x".repeat(201), reactions: ["shush"] } as unknown as ChatItem,
      { ...postItem({ id: "p2", sprout: "Bean", body: "Hi", createdAt: "2026-12-06T10:00:00.000Z", kind: "pulse" }), seed: { seedId: "s", seedVersion: "2" } } as unknown as ChatItem,
    ]);
    const back = restoreItems(JSON.parse(JSON.stringify(saved)));
    expect(back[0]).toMatchObject({ kind: "reply", target: "desktop:t1:reply", reactions: ["thumbs_up", "seedling"] });
    expect(back[1]).toMatchObject({ kind: "post", seed, reactions: ["check"] });
    expect(back[2]).not.toHaveProperty("target");
    expect(back[2]).not.toHaveProperty("reactions");
    expect(back[3]).not.toHaveProperty("seed");
  });
});

describe("Home reaction bar (#1287)", () => {
  const HOME = "4f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const pulse = { id: "c1", sprout: "Bean", body: "How did the dentist go?", createdAt: now, kind: "pulse", seed };

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const pill = (scope: Element, label: string): HTMLButtonElement | null => scope.querySelector(`.bean-reaction[aria-label^="${label}"]`);
  const openHome = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open"));
  };

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "Sounds good", model: "m" })),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString(), home: true })),
      chatThreadGet: vi.fn(async () => ({ id: HOME, title: "Home", items: [], noteSlug: null, home: { posts: [pulse] } })),
      homePending: vi.fn(async () => 0),
      chatMainSince: vi.fn(async () => ({ rows: [], cursor: 0, trimmed: false })),
      getConfig: vi.fn(async () => ({ proactivity: "medium" })),
      listSeeds: vi.fn(async () => []),
      routinesList: vi.fn(async () => []),
      chatReact: vi.fn(async (req: { emoji: string }) => (req.emoji === "seedling" ? { verb: "plant", done: false } : { verb: "x", done: true })),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k === "chatThreadTake" && t.chatThreadGet ? (id: string, mountId: string) => (t.chatThreadGet as (...a: string[]) => unknown)(id, mountId) : k.startsWith("on") ? () => {} : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("a single-Seed check-in: 👍 toggles in place, ✅ keeps its pill once it took, a refused 🌱 says so", async () => {
    await openHome();
    const bubble = shownChat().querySelector(".bean-pulse")!;
    expect(bubble.classList.contains("bean-reactable")).toBe(true);
    const labels = [...bubble.querySelectorAll(".bean-reaction")].map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Thumbs up", "Love it", "Thumbs down", "Plant a Seed", "Mark the Seed done", "Reply to this message", "Translate", "Copy"]);

    const up = pill(bubble, "Thumbs up")!;
    expect(up.getAttribute("aria-pressed")).toBe("false");
    await click(up);
    expect(bean.chatReact).toHaveBeenLastCalledWith({ messageId: "post:c1", text: "How did the dentist go?", emoji: "thumbs_up" }, expect.any(String));
    expect(pill(bubble, "Thumbs up")!.getAttribute("aria-pressed")).toBe("true");
    expect(pill(bubble, "Thumbs up")!.classList.contains("bean-reaction--on")).toBe(true);
    await click(pill(bubble, "Thumbs up"));
    expect(bean.chatReact).toHaveBeenLastCalledWith({ messageId: "post:c1", text: "How did the dentist go?", emoji: "thumbs_up", removed: true }, expect.any(String));
    expect(pill(bubble, "Thumbs up")!.getAttribute("aria-pressed")).toBe("false");

    await click(pill(bubble, "Mark the Seed done"));
    const done = pill(bubble, "Mark the Seed done")!;
    expect(done.getAttribute("aria-label")).toBe("Mark the Seed done — done");
    expect(done.disabled).toBe(true);
    expect(done.hasAttribute("aria-pressed")).toBe(false);

    await click(pill(bubble, "Plant a Seed"));
    const seedling = pill(bubble, "Plant a Seed")!;
    expect(seedling.classList.contains("bean-reaction--failed")).toBe(true);
    expect(seedling.disabled).toBe(false);

    // The picks ride the (debounced) save.
    const savedPost = (): unknown => (bean.chatThreadSave!.mock.calls.at(-1)?.[0] as { items: Array<{ kind: string; reactions?: string[] }> } | undefined)
      ?.items.find((it) => it.kind === "post")?.reactions;
    await vi.waitFor(() => expect(savedPost()).toEqual(["check"]), { timeout: 3000 });
  });

  it("Bean's reply reacts by its main-log turn key; a failed 👍 call puts the pick back", async () => {
    await openHome();
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "Went fine";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    const turnId = (bean.chat!.mock.calls[0]![0] as { turnId: string }).turnId;
    const bubble = [...shownChat().querySelectorAll(".bean-bubble--bean")].find((b) => b.textContent?.includes("Sounds good"))!;
    expect([...bubble.querySelectorAll(".bean-reaction")].map((b) => b.getAttribute("aria-label"))).not.toContain("Mark the Seed done");
    bean.chatReact!.mockResolvedValueOnce({ verb: "plant", done: true });
    await click(pill(bubble, "Plant a Seed"));
    expect(bean.chatReact).toHaveBeenLastCalledWith({ messageId: `desktop:${turnId}:reply`, text: "Sounds good", emoji: "seedling" }, expect.any(String));
    expect(pill(bubble, "Plant a Seed")!.disabled).toBe(true);

    bean.chatReact!.mockRejectedValueOnce(new Error("offline"));
    await click(pill(bubble, "Love it"));
    expect(pill(bubble, "Love it")!.getAttribute("aria-pressed")).toBe("false");
    expect(pill(bubble, "Love it")!.classList.contains("bean-reaction--failed")).toBe(true);
  });
});
