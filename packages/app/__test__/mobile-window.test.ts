// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ask } from "../src/mobile/native.js";
import type { Asks, ChatList, ChatView, Row, ToScreen } from "../src/mobile/wire.js";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";

// The iOS page: the real ChatWindow and ChatSession over src/mobile's stand-ins (vitest.config.ts
// swaps them in as esbuild.mobile.mjs does), with Swift played by `screen` and `tell`.
describe("the chat window behind the iOS app", () => {
  const OTHER = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const HOME = "1f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const NOW = new Date().toISOString();
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let posts: Array<Extract<ToScreen, { type: "chat" }>>;
  // What Shell.swift keeps.
  let screen: { view?: ChatView; rows: Row[]; list?: ChatList; notices: string[]; refills: Array<Extract<ToScreen, { type: "refill" }>> };

  const settle = async (ms = 80): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
  const tell = async <K extends keyof Asks>(name: K, args?: Parameters<Asks[K]>[0]): Promise<Awaited<ReturnType<Asks[K]>>> => {
    let out: unknown;
    let failed: { err: unknown } | undefined;
    await act(async () => { await ask(name, args).then((v) => { out = v; }, (err: unknown) => { failed = { err }; }); });
    await settle();
    if (failed) throw failed.err;
    return out as Awaited<ReturnType<Asks[K]>>;
  };
  const mount = async (): Promise<void> => { await act(async () => { render(h(ChatWindow, {}), root); });
    await vi.waitFor(async () => { await settle(); expect(screen.view?.home && screen.rows.length).toBe(1); });
  };
  const card = (): Row => screen.rows.find((r) => r.kind === "card")!;
  const texts = (): Array<[string, string | undefined]> => screen.rows.map((r) => [r.kind, r.text]);

  beforeEach(() => {
    posts = [];
    screen = { rows: [], notices: [], refills: [] };
    window.webkit = { messageHandlers: { bean: { postMessage: (m) => {
      const msg = m as ToScreen;
      if (msg.type === "chat") {
        posts.push(msg);
        const known = new Map([...screen.rows, ...msg.rows].map((r) => [r.id, r]));
        screen.view = msg.view;
        screen.rows = msg.order.map((id) => known.get(id)!);
        expect(screen.rows.every(Boolean)).toBe(true);
      } else if (msg.type === "chats") screen.list = msg.list;
      else if (msg.type === "notice") screen.notices.push(msg.text);
      else if (msg.type === "refill") screen.refills.push(msg);
    } } } };
    bean = {
      coreStatus: vi.fn(async () => ({ kind: "local" })),
      handshake: vi.fn(async () => ({ capabilities: [], core: "1.0.0" })),
      getModel: vi.fn(async () => "m"),
      getPendingChatHome: vi.fn(async () => true),
      listProjects: vi.fn(async () => [{ name: "app", path: "/p/app" }, { name: "lib", path: "/p/lib" }]),
      listSkills: vi.fn(async () => [{ name: "Daily brief", description: "What's on today", target: "chat" }]),
      listNotes: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude", "codex"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "first reply", model: "m" })),
      chatThreadList: vi.fn(async () => [
        { id: HOME, title: "Home", home: true, updatedAt: NOW, agents: [], starred: false, groupName: null },
        { id: OTHER, title: "other chat", updatedAt: NOW, agents: [], starred: true, groupName: "Work" },
      ]),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: NOW })),
      chatThreadGet: vi.fn(async (id: string) => (id === "home"
        ? { id: HOME, title: "Home", home: { posts: [], main: [] }, items: [{ kind: "reply", id: "item-1", text: "morning" }], noteSlug: null }
        : { id: OTHER, title: "other chat", items: [{ kind: "user", id: "item-1", text: "earlier ask" }, { kind: "reply", id: "item-2", text: "restored reply" }], noteSlug: null })),
      chatThreadTake: vi.fn(async (id: string, _m: string, lookOnly?: boolean) => {
        const thread = await bean.chatThreadGet!(id);
        return lookOnly ? { held: { by: "mac", why: "open" }, thread } : thread;
      }),
      chatYield: vi.fn(async (_m: string, answer: unknown) => answer === undefined),
      chatThreadSearch: vi.fn(async () => [{ id: OTHER, excerpt: "…restored reply…" }]),
      chatThreadGroup: vi.fn(async () => { throw new Error("disk full"); }),
      syncedChatList: vi.fn(async () => [{ surface: "discord", conversationId: "d1", kind: "channel", title: "ops", updatedAt: NOW, live: false }]),
      syncedChatGet: vi.fn(async () => [{ role: "user", text: "from my phone" }, { role: "bean", text: "hi back" }]),
      syncedChatSend: vi.fn(async () => ({ ok: true })),
      chatopsStatus: vi.fn(async () => ({ discord: { running: true, enabled: true }, teams: { running: false, enabled: false } })),
      homePending: vi.fn(async () => 0),
      liveStart: vi.fn(async () => ({ sessionId: "s1", handedOver: 0 })),
      saveNote: vi.fn(async () => ({ slug: "n1", version: 1, title: "Edited" })),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("opens Home and posts its view, rows and the chat list", async () => {
    await mount();
    expect(screen.view).toMatchObject({ home: true, mode: "bean", busy: false, newPosts: false, skills: [{ name: "daily-brief", description: "What's on today" }] });
    expect(screen.view!.agents.map((a) => a.who)).toEqual(["bean", "claude", "codex"]);
    expect(texts()).toEqual([["say", "morning"]]);
    expect(screen.list).toMatchObject({ homeActive: true, homeUnread: false, groups: ["Work"] });
    expect(screen.list!.sections.map((s) => [s.key, s.rows.map((r) => [r.title, r.via, r.editable])])).toEqual([
      ["group:Work", [["other chat", undefined, true]]], ["date:Today", [["#ops", "Discord", false]]],
    ]);
  });

  it("sends, then posts only the rows that are new or changed", async () => {
    await mount();
    let answer: (v: unknown) => void = () => {};
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    expect(await tell("send", { text: " hello " })).toEqual({ kind: "sent" });
    expect(texts().slice(1, 3)).toEqual([["me", "hello"], ["working", expect.any(String)]]);
    expect(screen.view).toMatchObject({ busy: true, stop: { label: "Stop" } });
    posts.length = 0;
    await act(async () => { answer({ reply: "**hi**", model: "m" }); });
    await settle();
    expect(texts()).toEqual([["say", "morning"], ["me", "hello"], ["say", "**hi**"]]);
    expect(posts.flatMap((p) => p.rows.map((r) => r.text))).not.toContain("morning");
    // Nothing changed, nothing posted.
    posts.length = 0;
    await act(async () => { listeners.onTaskStatus!([]); });
    await settle();
    expect(posts).toEqual([]);
  });

  it("replies with a quote, and refuses one whose message is gone", async () => {
    await mount();
    await tell("send", { text: "why?", quote: screen.rows[0]!.id });
    expect(screen.rows[1]).toMatchObject({ kind: "me", quote: { who: "Bean", text: "morning" } });
    expect(await tell("send", { text: "why?", quote: "gone" })).toMatchObject({ kind: "held" });
    expect(bean.chat).toHaveBeenCalledTimes(1);
  });

  it("a card's action reaches the core with the sheet's edits", async () => {
    await mount();
    bean.chat!.mockResolvedValueOnce({ reply: "drafted", model: "m", proposedNote: { title: "Draft", body: "body" } });
    await tell("send", { text: "note this" });
    expect(card().card).toMatchObject({ icon: "note", title: "Save a note", sub: "Draft", state: "asks", fields: [{ id: "title", value: "Draft" }, { id: "body", value: "body" }] });
    await tell("cardAction", { row: card().id, action: "save", values: { title: "Edited" } });
    expect(bean.saveNote!.mock.calls[0]![0]).toMatchObject({ title: "Edited", body: "body" });
    expect(card().card).toMatchObject({ state: "done", stateText: "Saved", actions: [] });
    await expect(tell("cardAction", { row: card().id, action: "save", values: {} })).rejects.toThrow("can't be done any more");
  });

  it("an agent send waits for its project, then goes", async () => {
    await mount();
    await tell("newChat");
    expect(await tell("send", { text: "@claude fix it" })).toEqual({ kind: "held", pickProject: true });
    expect(screen.view!.project).toMatchObject({ value: "?", options: [{ id: "?" }, { id: "/p/app" }, { id: "/p/lib" }, { id: "", label: "Scratch" }] });
    await tell("pick", { field: "project", value: "/p/lib" });
    expect(await tell("send", { text: "@claude fix it" })).toEqual({ kind: "sent" });
    expect(screen.view).toMatchObject({ mode: "claude", project: { value: "/p/lib" }, open: [{ who: "claude", project: "lib" }] });
  });

  it("switching chats posts the whole new one, and back Home too", async () => {
    await mount();
    const home = screen.view!.mountId;
    posts.length = 0;
    await tell("openChat", { id: OTHER });
    expect(screen.view!.mountId).not.toBe(home);
    await vi.waitFor(async () => { await settle(); expect(texts()).toEqual([["me", "earlier ask"], ["say", "restored reply"]]); });
    expect(posts.at(-1)!.order).toEqual(screen.rows.map((r) => r.id));
    expect(screen.list!.sections[0]!.rows[0]!.active).toBe(true);
    await tell("newChat");
    expect(screen.rows).toEqual([]);
    await tell("openHome");
    await vi.waitFor(async () => { await settle(); expect(screen.view!.home).toBe(true); expect(texts()).toEqual([["say", "morning"]]); });
  });

  it("a chat opened on the Mac turns read-only here, and one tap takes it back with its draft's key", async () => {
    await mount();
    const { mountId } = screen.view!;
    expect(screen.view!.draftKey).toBe("home");
    await act(async () => { listeners.onChatHandover!(mountId); });
    await vi.waitFor(async () => { await settle(); expect(screen.view!.readOnly).toBeDefined(); });
    expect(bean.chatYield).toHaveBeenCalledWith(mountId);
    expect(screen.view!.readOnly).toEqual({ text: expect.stringContaining("Mac"), actions: [{ id: "away", label: "Take back" }] });
    expect(await tell("send", { text: "too late" })).toEqual({ kind: "held", hint: screen.view!.readOnly!.text });
    await tell("viewAction", { action: "away" });
    await vi.waitFor(async () => { await settle(); expect(screen.view!.readOnly).toBeUndefined(); });
    expect(screen.view!.draftKey).toBe("home");
    expect(screen.view!.mountId).not.toBe(mountId);
  });

  it("asks before leaving an off-the-record chat with an agent at work", async () => {
    await mount();
    await tell("newChat");
    await tell("toggleIncognito");
    let done: (v: unknown) => void = () => {};
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { done = r; }));
    await tell("send", { text: "one" });
    await tell("send", { text: "two" }); // queued: leaving would drop it
    expect(screen.rows.at(-1)).toMatchObject({ kind: "me", text: "two", pending: "Queued" });
    await tell("openHome");
    expect(screen.view!.readOnly!.actions.map((a) => a.label)).toEqual(["Keep working", "Stop & switch"]);
    await tell("viewAction", { action: "keep" });
    expect(screen.view!.readOnly).toBeUndefined();
    await tell("openHome");
    await tell("viewAction", { action: "leave" });
    await vi.waitFor(async () => { await settle(); expect(screen.view!.home).toBe(true); });
    await act(async () => { done({ reply: "late", model: "m" }); });
  });

  it("shows a Discord chat and sends to it", async () => {
    await mount();
    await tell("openChat", { id: "discord:d1" });
    expect(screen.view!.mountId).toBe("discord:d1");
    expect(texts().slice(0, 2)).toEqual([["me", "from my phone"], ["say", "hi back"]]);
    expect(await tell("send", { text: "on it" })).toEqual({ kind: "sent" });
    expect(bean.syncedChatSend).toHaveBeenCalledWith("discord", "d1", "on it", expect.any(String));
    await expect(tell("pick", { field: "effort", value: "low" })).rejects.toThrow("can't do that here");
    await tell("openHome");
    expect(screen.view!.home).toBe(true);
    expect(await tell("send", { text: "back" })).toEqual({ kind: "sent" });
  });

  it("searches messages and titles, and says why a group change failed", async () => {
    await mount();
    expect(await tell("searchChats", { query: "restored" })).toEqual([{ id: OTHER, title: "other chat", snippet: "…restored reply…" }]);
    expect(await tell("searchChats", { query: "ops" })).toContainEqual({ id: "discord:d1", title: "#ops", snippet: "" });
    expect(await tell("groupChat", { id: OTHER, group: null })).toBe("disk full");
  });

  it("hands a queued message back to the composer", async () => {
    await mount();
    bean.chat!.mockImplementationOnce(() => new Promise(() => {}));
    await tell("newChat");
    await tell("send", { text: "one" });
    await tell("send", { text: "two" });
    await tell("toggleIncognito");
    expect(screen.refills).toMatchObject([{ mountId: screen.view!.mountId, text: "two" }]);
  });
});
