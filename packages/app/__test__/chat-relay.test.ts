// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { LiveCli } from "@bean/core";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { newRound, newTalk, RELAY_MAX, relayAgents, relayNext, turnEnded, type Talk } from "../src/renderer/components/chat/relay.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

/** A round where replies were passed on already, unless `passed` says otherwise. */
const talk = (said: Array<[LiveCli, string]>, from: Talk = { ...newTalk(), passed: 1 }): Talk => said.reduce((t, [a, text]) => turnEnded(t, a, text), from);

describe("relayNext", () => {
  it("only sessions the user messaged take part, not another one of the same CLI", () => {
    const items: ChatItem[] = [{ kind: "user", id: "1", text: "q", to: "codex", live: { session: "old", project: "" } }];
    expect(relayAgents(items, [{ agent: "claude", messaged: true }, { agent: "codex", messaged: false, session: "new" }])).toEqual(["claude"]);
    expect(relayAgents(items, [{ agent: "claude", messaged: true }, { agent: "codex", messaged: false, session: "old" }])).toEqual(["claude", "codex"]);
  });
  it("hands the newest reply to the agent quiet the longest", () => {
    expect(relayNext(talk([["codex", "a"], ["claude", "b"], ["agy", "c"]]), ["claude", "codex", "agy"])).toEqual({ from: "agy", to: "codex" });
    expect(relayNext(talk([["claude", "a"]]), ["claude", "codex"])).toEqual({ from: "claude", to: "codex" });
    expect(relayNext(newTalk(), ["claude", "codex"])).toBeUndefined();
  });
  it("ends once every other agent has nothing to add", () => {
    const two = talk([["claude", "a"], ["codex", "agreed\n\n🤝\n"]]);
    expect(relayNext(two, ["claude", "codex"])).toBe("done");
    expect(relayNext(two, ["claude", "codex", "agy"])).toEqual({ from: "codex", to: "agy" });
    expect(relayNext(talk([["agy", "🤝"]], two), ["claude", "codex", "agy"])).toBe("done");
    expect(relayNext(talk([["codex", "🤝"]], two), ["claude", "codex", "agy"])).toEqual({ from: "codex", to: "agy" }); // the same agent twice
    expect(relayNext(talk([["claude", "a"], ["codex", "🤝 but one thing"]]), ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
  });
  it("a new round forgets earlier marks, and one on an answer to the user doesn't count", () => {
    const again = newRound(talk([["claude", "a"], ["codex", "🤝"]]));
    expect(relayNext(again, ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
    expect(relayNext(talk([["agy", "🤝"]], { ...again, passed: 1 }), ["claude", "codex", "agy"])).toEqual({ from: "agy", to: "claude" });
    expect(relayNext(talk([["codex", "🤝"]], newTalk()), ["claude", "codex"])).toEqual({ from: "codex", to: "claude" });
  });
});

describe("Let them talk (chat window)", () => {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((res) => setTimeout(res, 0)); }); };
  const chat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const send = async (text: string): Promise<void> => {
    const ta = chat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const emit = async (agent: LiveCli, e: Record<string, unknown>): Promise<void> => {
    await act(async () => { listeners.onLiveEvent!({ sessionId: `s-${agent}`, agent, mountId: bean.liveStart!.mock.calls[0]![1], seq: 1, ...e }); });
    await flush();
  };
  const reply = async (agent: LiveCli, result: string, extra: Record<string, unknown> = {}): Promise<void> => {
    await emit(agent, { type: "consumed", count: 1 });
    await emit(agent, { type: "turn", result, ...extra });
  };
  const toggle = (): HTMLElement | null => chat().querySelector(".bean-agent-relay");
  const flip = async (): Promise<void> => { await act(async () => { toggle()!.click(); }); await flush(); };
  const sends = (): Array<{ to: string; text: string; delta: string[] }> => bean.liveSend!.mock.calls.map((c) =>
    ({ to: c[0] as string, text: c[1] as string, delta: ((c[3] ?? []) as Array<{ text: string }>).map((d) => d.text) }));

  beforeEach(async () => {
    bean = {
      getModel: vi.fn(async () => "m"), listProjects: vi.fn(async () => []), listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude", "codex"]), availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []), chatAttach: vi.fn(), chatRelease: vi.fn(), homePending: vi.fn(async () => 0),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString() })),
      liveStart: vi.fn(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 })),
      liveSend: vi.fn(async (_id: string, _text: string, _m: string, delta?: unknown[]) => ({ caughtUp: delta?.length ?? 0, truncated: false })),
      liveInterrupt: vi.fn(async () => true),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude idea?");
    await reply("claude", "do X");
    expect(toggle()).toBeNull(); // one agent has nobody to talk to
    await send("@codex and you?");
    await reply("codex", "do Y");
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("off: nothing is passed on. On: the newest reply goes over, each answer goes back, until one is done", async () => {
    expect(sends()).toEqual([]);
    await flip();
    expect(toggle()!.getAttribute("aria-checked")).toBe("true");
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ to: "s-claude", delta: ["and you?", "do Y"] });
    expect(chat().textContent).toContain("Codex → Claude Code");
    expect([...chat().querySelectorAll(".bean-agent-roster-chip")].map((c) => c.textContent!.slice(0, 5))).toEqual(["Claud", "Codex"]); // order holds
    await reply("claude", "Y, but Z");
    expect(sends()[1]).toMatchObject({ to: "s-codex", delta: ["Y, but Z"] }); // never the ask, as if the user wrote it
    await reply("codex", "Agreed.\n🤝");
    expect(sends()).toHaveLength(2);
    expect(chat().textContent).toContain("over to you");
    // Still on: the next message starts them again.
    await send("@claude and tests?");
    await reply("claude", "yes");
    expect(sends().slice(2).map((s) => s.to)).toEqual(["s-claude", "s-codex"]);
  });

  it("a stopped or failed turn is not passed on, nor one that finishes as Stop is pressed", async () => {
    await flip();
    await reply("claude", "half", { interrupted: true });
    expect(sends()).toHaveLength(1);
    await send("@claude go on");
    await reply("claude", "oops", { failed: "limit" });
    expect(sends()).toHaveLength(2);
    await send("@claude hm");
    await reply("claude", ""); // nothing said: never an older reply again
    expect(sends()).toHaveLength(3);
    await send("@claude again");
    await act(async () => { ([...chat().querySelectorAll(".bean-agent-roster button")].find((b) => b.textContent === "Stop") as HTMLElement).click(); });
    await reply("claude", "just made it");
    expect(sends()).toHaveLength(4);
  });

  it("a refused send stops the talk instead of retrying it", async () => {
    bean.liveSend!.mockResolvedValue({ error: "That agent session has ended." });
    await flip();
    expect(sends()).toHaveLength(1);
  });

  it(`pauses after ${RELAY_MAX} replies, and turning it back on goes on`, async () => {
    await flip();
    for (let i = 0; i < RELAY_MAX; i++) await reply(i % 2 ? "codex" : "claude", `point ${i}`);
    expect(sends()).toHaveLength(RELAY_MAX);
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await flip();
    expect(sends()).toHaveLength(RELAY_MAX + 1);
  });

  it("waits for every agent to finish, and turns off when one ends", async () => {
    await flip(); // claude is answering
    await send("@codex one more thing");
    await reply("claude", "first");
    expect(sends()).toHaveLength(2); // codex still busy
    await reply("codex", "second");
    expect(sends()).toHaveLength(3);
    await emit("codex", { type: "ended", reason: "ended" });
    expect(toggle()).toBeNull();
    await reply("claude", "alone");
    expect(sends()).toHaveLength(3);
  });

  it("Stop holds although the other agent finishes later, until the user speaks", async () => {
    await flip(); // claude is answering
    await send("@codex and?");
    await act(async () => { ([...chat().querySelectorAll(".bean-agent-roster-chip")].find((c) => c.textContent!.includes("Claude"))!.querySelector("button") as HTMLElement).click(); });
    await reply("claude", "half", { interrupted: true });
    await reply("codex", "mine");
    expect(sends()).toHaveLength(2);
    await send("@claude go on");
    await reply("claude", "ok");
    expect(sends().at(-1)).toMatchObject({ to: "s-codex" });
    expect(sends()).toHaveLength(4);
  });

  it("the newest reply is the one that finished last, wherever its bubble started", async () => {
    await send("@claude long one");
    await send("@codex short one");
    await flip();
    await reply("codex", "short");
    await reply("claude", "long");
    expect(sends()[2]).toMatchObject({ to: "s-codex", delta: ["long"] });
  });

  it("the passed-on reply rides last, so the caps never drop it", async () => {
    await send("@claude long one");
    await send("@bean meanwhile"); // sits below claude's bubble
    await flip();
    await reply("claude", "long");
    expect(sends().at(-1)!.delta.at(-1)).toBe("long");
    expect(sends().at(-1)!.delta).toContain("meanwhile");
  });

  it("a send whose answer comes after Stop doesn't undo the Stop", async () => {
    await flip(); // claude is answering
    let ack!: (r: unknown) => void;
    bean.liveSend!.mockImplementationOnce(() => new Promise((res) => { ack = res; }));
    await send("@codex and?");
    await act(async () => { ([...chat().querySelectorAll(".bean-agent-roster-chip")].find((c) => c.textContent!.includes("Claude"))!.querySelector("button") as HTMLElement).click(); });
    await reply("claude", "half", { interrupted: true });
    await act(async () => { ack({ caughtUp: 0, truncated: false }); });
    await flush();
    await reply("codex", "mine");
    expect(sends()).toHaveLength(2);
  });

  it("a passed-on reply's pickup leaves a user message sent right after it unread", async () => {
    await flip();
    await send("@claude wait");
    const unread = (): number => chat().textContent!.split("(not read yet)").length - 1;
    expect(unread()).toBe(1);
    await emit("claude", { type: "consumed", count: 1 });
    expect(unread()).toBe(1);
    await emit("claude", { type: "consumed", count: 1 });
    expect(unread()).toBe(0);
  });

  it("an answer to the send that lands after its turn ended opens no Working bubble", async () => {
    let ack!: (r: unknown) => void;
    bean.liveSend!.mockImplementationOnce(() => new Promise((res) => { ack = res; }));
    await flip();
    await reply("claude", "fast");
    await act(async () => { ack({ caughtUp: 2, truncated: false }); });
    await flush();
    await reply("codex", "next");
    expect(sends().map((x) => x.to)).toEqual(["s-claude", "s-codex", "s-claude"]);
  });

  it("only a message that goes out starts a new round: a bare @agent doesn't", async () => {
    await flip();
    for (let i = 0; i < RELAY_MAX - 1; i++) await reply(i % 2 ? "codex" : "claude", `point ${i}`);
    await send("@claude");
    await reply("codex", "last");
    expect(sends()).toHaveLength(RELAY_MAX);
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
  });
});
