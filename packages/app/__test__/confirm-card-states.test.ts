// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render, type VNode } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { NoteCard } from "../src/renderer/components/chat/NoteCard.js";
import { SkillCard } from "../src/renderer/components/chat/SkillCard.js";
import { SendCard } from "../src/renderer/components/chat/SendCard.js";
import { RoutineDraftCard } from "../src/renderer/components/chat/RoutineDraftCard.js";
import { isConnectionLost } from "../src/renderer/shared/remote-refusal.js";
import { roomBean } from "./room-bean.js";

// #1540: a confirm card takes one tap ("saving"), a connection lost after the tap went out settles it
// "may have gone through" (never offered again), and an op the core doesn't run disables it.
const LOST = new Error("Error invoking remote method 'saveNote': Error: Lost the connection to me@box.");
const noop = (): void => {};
const sendCard = { id: "p1", destination: "ops", body: "hi", options: [{ id: "0", surface: "discord" as const, label: "#ops" }], pick: "0" };
const draft = { id: "d1", name: "album", commitment: true, how: ["poll"], tellYou: ["Home"] };

describe("confirm card states (#1540)", () => {
  let root: HTMLDivElement;
  const show = (node: VNode): HTMLDivElement => { act(() => render(node, root)); return root; };
  const buttons = (): Array<[string, boolean]> => [...root.querySelectorAll("button")].map((b) => [b.textContent ?? "", b.disabled]);
  beforeEach(() => {
    (window as unknown as { bean: unknown }).bean = { chatopsStatus: async () => undefined };
    root = document.createElement("div");
  });
  afterEach(() => render(null, root));

  it("only a dropped connection reads as may-have-gone-through", () => {
    expect(isConnectionLost(LOST)).toBe(true);
    expect(isConnectionLost(new Error("Not connected to me@box — reconnecting."))).toBe(false); // never sent
    expect(isConnectionLost(new Error("saveNote isn't available on remote cores yet."))).toBe(false);
  });

  it("saving: no second tap; unknown: no tap again, points at where to look", () => {
    const note = { title: "T", body: "B" };
    expect(show(h(NoteCard, { note, state: "saving", onSave: noop, onDismiss: noop })).textContent).toContain("Saving");
    expect(buttons()).toEqual([]);
    show(h(NoteCard, { note, state: "unknown", onSave: noop, onDismiss: noop }));
    expect(root.textContent).toContain("May have gone through — check Notes.");
    expect(buttons()).toEqual([]);
    show(h(SkillCard, { skill: { name: "s", body: "b" }, skills: [], state: "unknown", onSave: noop, onDismiss: noop }));
    expect(root.textContent).toContain("May have gone through — check Skills.");
    expect(buttons()).toEqual([]);
    show(h(SendCard, { card: sendCard, state: "unknown", onSend: noop, onDismiss: noop }));
    expect(root.textContent).toContain("May have gone through — check the channel.");
    expect(buttons()).toEqual([]);
    show(h(RoutineDraftCard, { card: draft, state: "unknown", onSave: noop, onDismiss: noop }));
    expect(root.textContent).toContain("May have gone through — check Sprouts.");
    expect(buttons()).toEqual([]);
  });

  it("blocked: the action is off and says why; Dismiss still works", () => {
    const why = "That isn't available on remote cores yet.";
    show(h(NoteCard, { note: { title: "T", body: "B", slug: "n" }, state: "pending", blocked: why, onSave: noop, onDismiss: noop }));
    expect(root.textContent).toContain(why);
    expect(buttons()).toEqual([["Update note", true], ["Save as new note", true], ["Dismiss", false]]);
    show(h(SkillCard, { skill: { name: "s", body: "b" }, skills: [], state: "pending", blocked: why, onSave: noop, onDismiss: noop }));
    expect(buttons()).toEqual([["Save skill", true], ["Dismiss", false]]);
    show(h(SendCard, { card: sendCard, state: "pending", blocked: why, onSend: noop, onDismiss: noop }));
    expect(buttons()).toEqual([["Send", true], ["Cancel", false]]);
    show(h(RoutineDraftCard, { card: draft, state: "pending", blocked: why, onSave: noop, onDismiss: noop }));
    expect(buttons()).toEqual([["Save", true], ["Cancel", false]]);
  });
});

describe("confirm card taps in the chat (#1540)", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let chats: ReturnType<typeof roomBean>;
  let root: HTMLDivElement;
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const button = (label: string): HTMLButtonElement | undefined =>
    [...shown().querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const ask = async (): Promise<void> => {
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "go";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const mount = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await ask();
  };

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      // A local core with its handshake in: the confirm cards' ops are known to run (#1540).
      coreStatus: vi.fn(async () => ({ kind: "local" })),
      handshake: vi.fn(async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] })),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      listNotes: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "Here:", model: "m", proposedNote: { title: "T", body: "B" }, sendCard, routineDraft: draft })),
    };
    chats = roomBean(bean);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("a double tap saves once; an answer lost on its way back shows what the core did, never the card again", async () => {
    let done!: (slug: string) => void;
    bean.saveNote = vi.fn(() => new Promise((r) => { done = r; }));
    bean.sendToDestination = vi.fn(async () => ({ ok: true }));
    bean.routineDraftSave = vi.fn(async () => ({ ok: true }));
    for (const call of ["saveNote", "sendToDestination", "routineDraftSave"]) chats.wire[call] = () => { throw LOST; };
    await mount();
    const save = button("Save note")!;
    await act(async () => { save.click(); save.click(); });
    await flush();
    expect(bean.saveNote).toHaveBeenCalledTimes(1);
    expect(button("Save note")).toBeUndefined();
    await act(async () => { done("t"); });
    await flush();
    await act(async () => { button("Send")!.click(); });
    await flush();
    await act(async () => { button("Save")!.click(); });
    await flush();
    for (const label of ["Save note", "Send", "Save"]) expect(button(label), label).toBeUndefined();
    expect(chats.items().flatMap((it) => (it.kind === "note" || it.kind === "send" || it.kind === "routine" ? [it.state] : []))).toEqual(["saved", "sent", "saved"]);
    expect(shown().textContent).not.toContain("Couldn't");
  });

  it("a refusal (nothing ran) puts the card back to pending with the error", async () => {
    bean.saveNote = vi.fn(async () => { throw new Error("disk full"); });
    await mount();
    await act(async () => { button("Save note")!.click(); });
    await flush();
    expect(shown().textContent).toContain("Couldn't save the note: disk full");
    expect(button("Save note")?.disabled).toBe(false);
  });

  describe("signal and hold cards (#1673)", () => {
    const signal = { id: "c1", kind: "signal", action: "set", title: "Set deploy", change: "busy → idle", lines: ["Lets 1 sprout run: ship"] };
    const reply = (extra: object, capabilities = ["ops"], ops = ["chatBoardConfirm", "chatGroupPauseConfirm"]): void => {
      bean.chat = vi.fn(async () => ({ reply: "Here:", model: "m", ...extra }));
      bean.handshake = vi.fn(async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities, ops }));
    };
    const tap = async (label: string): Promise<void> => { await act(async () => { button(label)!.click(); button(label)?.click(); }); await flush(); };

    it("drift shows the new version to confirm; then it settles as Set", async () => {
      reply({ coordinationCard: signal });
      const answers = [{ changed: { ...signal, id: "c2", change: "frozen → idle" } }, { done: true }];
      bean.chatBoardConfirm = vi.fn(async () => answers.shift());
      await mount();
      await tap("Set");
      expect(shown().textContent).toContain("This changed — here's the new version");
      expect(shown().textContent).toContain("frozen → idle");
      await tap("Set");
      expect(bean.chatBoardConfirm.mock.calls.map((c) => c[0])).toEqual(["c1", "c2"]);
      expect(shown().querySelector(".bean-card [role=status]")?.textContent).toBe("Set");
      expect(button("Set")).toBeUndefined();
    });

    it("an answer lost on its way back shows what the core did, never the card again; Cancel tells the core", async () => {
      reply({ coordinationCard: signal });
      bean.chatBoardConfirm = vi.fn(async () => ({ done: true }));
      chats.wire.chatBoardConfirm = () => { throw LOST; };
      await mount();
      await tap("Set");
      expect(shown().querySelector(".bean-card [role=status]")?.textContent).toBe("Set");
      expect(button("Set")).toBeUndefined();
      reply({ coordinationCard: { ...signal, id: "g1", kind: "group", action: "pause", title: "Pause Work" } });
      bean.chatGroupPauseConfirm = vi.fn(async () => ({ done: true }));
      await ask();
      await tap("Cancel");
      expect(bean.chatGroupPauseConfirm).toHaveBeenCalledWith({ cancel: "g1" }, expect.any(String));
      expect(bean.chatGroupPauseConfirm).toHaveBeenCalledTimes(1);
    });

    const plan = { routine: "ship", action: "run", actionLine: "Runs its steps once now", resultsTo: "this chat", paused: false, queuesNew: false };
    const blocked = { text: "deploy = busy", on: "deploy", canForce: true };
    it("a sprout refused by a hold waits again with the reason; Run anyway sends force", async () => {
      reply({ sproutRun: plan });
      const answers = [{ reason: "it's on hold", blocked }, { jobId: "j1" }];
      bean.chatSproutRun = vi.fn(async () => answers.shift());
      await mount();
      await tap("Run");
      expect(shown().textContent).toContain("On hold: deploy = busy");
      await tap("Run anyway");
      expect(bean.chatSproutRun.mock.calls.map((c) => Boolean(c[3]))).toEqual([false, true]);
    });

    it("a held todo queues first, then the same card runs that one task", async () => {
      reply({ proposedTodo: { routine: "drain", text: "fix it" } });
      const answers = [{ jobId: "j1", outcome: "queued", blocked }, { jobId: "j1", outcome: "running" }];
      bean.chatTodoDispatch = vi.fn(async () => answers.shift());
      await mount();
      await tap("Run now");
      expect(shown().textContent).toContain("Queued — waiting on `deploy`");
      await tap("Run 1 task anyway");
      expect(bean.chatTodoDispatch.mock.calls.map((c) => c[5])).toEqual([false, "j1"]);
      expect(shown().textContent).toContain("Running only this task");
    });

    it("a core without the ops never gets force", async () => {
      reply({ sproutRun: { ...plan, held: blocked } }, ["ops"], ["roomSend"]);
      bean.coreStatus = vi.fn(async () => ({ kind: "remote", host: "me@box", state: "attached" }));
      bean.chatSproutRun = vi.fn(async () => ({ reason: "it's on hold", blocked }));
      vi.resetModules(); // the core status and handshake are kept per module
      const fresh = (await import("../src/renderer/components/chat/ChatWindow.js")).ChatWindow;
      await act(async () => { render(h(fresh, {}), root); });
      await flush();
      await ask();
      expect(button("Run anyway")).toBeUndefined();
      await tap("Run");
      expect(bean.chatSproutRun.mock.calls.map((c) => Boolean(c[3]))).toEqual([false]);
    });
  });
});
