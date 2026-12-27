// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, test, vi } from "vitest";
import { HOLD_MS, createTaskBubbles, liveBadgeAgent } from "../src/renderer/task-bubbles.js";
import { HOME_JOB_ID, homeJob, type TaskJob } from "@bean/host";

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class { observe(): void {} disconnect(): void {} });
});
afterEach(() => { document.body.innerHTML = ""; });

const job = (id: string, patch: Partial<TaskJob>): TaskJob =>
  ({ id, kind: "routine", name: id, line: "step", detail: "", steps: ["one"], step: 0, startedAt: 0, state: "running", ...patch });

function mount(jobs: TaskJob[]) {
  const box = document.createElement("div");
  document.body.append(box);
  const onStop = vi.fn();
  const b = createTaskBubbles(box, () => {}, () => {}, () => {}, () => {}, () => {}, onStop);
  b.update(jobs);
  const open = (id: string): void => box.querySelector<HTMLElement>(`.bean-bubble[data-id="${id}"]`)!.click();
  return { box, b, onStop, open };
}

test("Stop renders only in an expanded running sprout bubble, outside the bubble button", () => {
  const { box, onStop, open } = mount([
    job("routine:r:1", { routine: "r", name: "fix the login bug" }),
    job("delegate:1", { kind: "delegate" }),
    job("routine:done", { routine: "done", state: "done" }),
  ]);
  expect(box.querySelector(".bean-bubble-stop")).toBeNull(); // collapsed
  open("delegate:1");
  expect(box.querySelector(".bean-bubble-stop")).toBeNull();
  open("routine:r:1");
  const stop = box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!;
  expect(stop.textContent).toBe("Stop");
  expect(stop.closest(".bean-bubble")).toBeNull();
  stop.click();
  expect(onStop).toHaveBeenCalledExactlyOnceWith("r", "routine:r:1");
  // Clicking Stop doesn't toggle the bubble shut.
  expect(box.querySelector(".bean-bubble-stop")).not.toBeNull();
});

test("Stop is for its own run among siblings, disables while stopping, and keeps focus across re-renders", () => {
  const jobs = [job("routine:r:1", { routine: "r" }), job("routine:r:2", { routine: "r" })];
  const { box, b, onStop, open } = mount(jobs);
  open("routine:r:2");
  box.querySelector<HTMLElement>(".bean-bubble-stop")!.click();
  expect(onStop).toHaveBeenCalledExactlyOnceWith("r", "routine:r:2");
  open("routine:r:1");
  const stop = box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!;
  expect(stop.textContent).toBe("Stop");
  stop.focus();
  b.update([...jobs]); // a step event re-renders the stack
  expect(document.activeElement?.classList.contains("bean-bubble-stop")).toBe(true);
  b.update([{ ...jobs[0]!, line: "Stopping…" }, jobs[1]!]);
  const stopping = box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!;
  expect(stopping.disabled).toBe(true);
  expect(stopping.textContent).toBe("Stopping…");
  expect((document.activeElement as HTMLElement).dataset.id).toBe("routine:r:1");
  open("routine:r:2"); // the sibling's stays live
  expect(box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!.disabled).toBe(false);
});

test("the stack holds still under the pointer: a vanished memory bubble's click still opens Persona", () => {
  const box = document.createElement("div");
  document.body.append(box);
  const onMemory = vi.fn(), onChat = vi.fn(), onDismiss = vi.fn();
  const b = createTaskBubbles(box, () => {}, onDismiss, onMemory, () => {}, onChat);
  const delegate = job("delegate:1", { kind: "delegate", mountId: "m1", steps: undefined });
  const memory = job("memory:batch", { kind: "memory", state: "done", line: "🧠 Remembered 2 · click to review", steps: undefined });
  b.update([delegate, memory]);
  const stack = box.querySelector(".bean-bubble-stack")!;
  const ids = (): string[] => [...box.querySelectorAll<HTMLElement>(".bean-bubble")].map((n) => n.dataset.id!);
  stack.dispatchEvent(new Event("pointermove"));
  b.update([{ ...delegate, line: "new output" }]); // the memory bubble's linger ran out
  expect(ids()).toEqual(["delegate:1", "memory:batch"]);
  box.querySelector<HTMLElement>('.bean-bubble[data-id="memory:batch"]')!.click();
  expect(onMemory).toHaveBeenCalledOnce();
  expect(onChat).not.toHaveBeenCalled();
  expect(onDismiss).toHaveBeenCalledWith("memory:batch");
  expect(ids()).toEqual(["delegate:1"]); // the click catches up at once
  // Same bubbles, new text: still renders under the pointer; a new bubble waits for pointerleave.
  b.update([{ ...delegate, line: "more output" }]);
  expect(box.textContent).toContain("more output");
  b.update([{ ...delegate, line: "more output" }, memory]);
  expect(ids()).toEqual(["delegate:1"]);
  stack.dispatchEvent(new Event("pointerleave"));
  expect(ids()).toEqual(["delegate:1", "memory:batch"]);
});

test("a finished sprout bubble opens its run by routine, not by the queued task's text it shows", () => {
  const box = document.createElement("div");
  document.body.append(box);
  const onRun = vi.fn();
  const b = createTaskBubbles(box, () => {}, () => {}, () => {}, onRun);
  const startedAt = "2026-01-01T14:00:00.000Z";
  const click = (patch: Partial<TaskJob>): void => {
    b.update([job("routine:r:1", { state: "done", ...patch })]);
    const bubble = box.querySelector<HTMLElement>(".bean-bubble")!;
    expect(bubble.textContent).toContain(patch.name);
    bubble.click();
  };
  click({ name: "fix the login bug", routine: "r", runStartedAt: startedAt });
  expect(onRun).toHaveBeenLastCalledWith({ routine: "r", startedAt });
  click({ name: "fix the login bug", routine: "r" });
  expect(onRun).toHaveBeenLastCalledWith({ routine: "r" });
  click({ name: "nightly", runStartedAt: startedAt });
  expect(onRun).toHaveBeenLastCalledWith({ routine: "nightly", startedAt });
  expect(onRun).toHaveBeenCalledTimes(3);
});

test("a bot live session bubble opens its synced chat; a finished one is dismissed by the click", () => {
  const box = document.createElement("div");
  document.body.append(box);
  const onChat = vi.fn(), onSynced = vi.fn(), onDismiss = vi.fn();
  const b = createTaskBubbles(box, () => {}, onDismiss, () => {}, () => {}, onChat, () => {}, () => {}, onSynced);
  const synced = { surface: "discord" as const, conversationId: "c1" };
  b.update([job("discord:live:c1", { kind: "delegate", steps: undefined, synced })]);
  const bubble = (): HTMLElement => box.querySelector<HTMLElement>('.bean-bubble[data-id="discord:live:c1"]')!;
  expect(bubble().title).toBe("Open chat");
  bubble().click();
  expect(onSynced).toHaveBeenCalledExactlyOnceWith(synced);
  expect(onDismiss).not.toHaveBeenCalled();
  b.update([job("discord:live:c1", { kind: "delegate", steps: undefined, synced, state: "failed" })]);
  bubble().click();
  expect(onDismiss).toHaveBeenCalledWith("discord:live:c1");
  expect(onSynced).toHaveBeenCalledTimes(2);
  expect(onChat).not.toHaveBeenCalled();
});

test("a Bean turn's bubble opens its chat: running stays, a failed one is dismissed by the click", () => {
  const box = document.createElement("div");
  document.body.append(box);
  const onChat = vi.fn(), onDismiss = vi.fn();
  const b = createTaskBubbles(box, () => {}, onDismiss, () => {}, () => {}, onChat);
  const turn = job("chat:1", { kind: "chat", steps: undefined, line: "Thinking…", mountId: "m1" });
  b.update([turn, job("chat:old", { kind: "chat", steps: undefined })]); // no mount: expands as before
  const el = (id: string): HTMLElement => box.querySelector<HTMLElement>(`.bean-bubble[data-id="${id}"]`)!;
  expect(el("chat:1").title).toBe("Open chat");
  expect(el("chat:old").getAttribute("aria-expanded")).toBe("false");
  el("chat:1").click();
  expect(onChat).toHaveBeenCalledExactlyOnceWith("m1");
  expect(onDismiss).not.toHaveBeenCalled();
  b.update([job("chat:error:m1", { kind: "chat", steps: undefined, state: "failed", line: "boom", mountId: "m1" })]);
  el("chat:error:m1").click();
  expect(onDismiss).toHaveBeenCalledExactlyOnceWith("chat:error:m1");
  expect(onChat).toHaveBeenLastCalledWith("m1");
});

test("a live session waiting on the user has no caret and doesn't count as running", () => {
  const live = job("live:1", { kind: "live", agent: "claude", steps: undefined, line: "Working…", mountId: "m1" });
  const { box, b } = mount([live]);
  expect(box.querySelector(".bean-bubble-caret")).not.toBeNull();
  expect(b.running()).toBe(true);
  const waiting = { ...live, line: "Waiting for you", waiting: true };
  b.update([waiting]);
  expect(box.querySelector(".bean-bubble-caret")).toBeNull();
  expect(box.textContent).toContain("Waiting for you");
  expect(b.running()).toBe(false);
  expect(liveBadgeAgent([waiting])).toBe("claude"); // the pet keeps its badge
  b.update([live]);
  expect(box.querySelector(".bean-bubble-caret")).not.toBeNull();
  expect(b.running()).toBe(true);
});

test("a frozen stack's Stop still shows Stopping", () => {
  const { box, b, open } = mount([job("routine:r:1", { routine: "r" })]);
  open("routine:r:1");
  box.querySelector(".bean-bubble-stack")!.dispatchEvent(new Event("pointermove"));
  b.update([job("routine:r:1", { routine: "r" }), job("routine:r:2", { routine: "r" })]);
  expect(box.querySelectorAll(".bean-bubble")).toHaveLength(1); // held
  expect(box.querySelector(".bean-bubble-stop")!.textContent).toBe("Stop");
  b.update([job("routine:r:1", { routine: "r", line: "Stopping…" }), job("routine:r:2", { routine: "r" })]);
  expect(box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!.disabled).toBe(true);
});

test("a held bubble that's gone stops reading as running, and a still pointer releases the hold", () => {
  vi.useFakeTimers();
  try {
    const { box, b } = mount([job("chat:1", { kind: "chat", line: "Thinking…", steps: undefined })]);
    box.querySelector(".bean-bubble-stack")!.dispatchEvent(new Event("pointermove"));
    b.update([]); // the reply arrived: main drops the turn's bubble
    expect(box.querySelector(".bean-bubble-meta")!.textContent).toBe("done");
    vi.advanceTimersByTime(HOLD_MS); // e.g. the avatar hid without a pointerleave
    expect(box.querySelectorAll(".bean-bubble")).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

describe("clicks survive a re-rendering stack (#1093)", () => {
  // A real click: pointerdown, (a push lands), pointerup, then click on the node pressed first.
  const press = (node: HTMLElement): void => { node.dispatchEvent(new Event("pointerdown", { bubbles: true })); };
  const lift = (node: HTMLElement): void => { node.dispatchEvent(new Event("pointerup", { bubbles: true })); node.click(); };

  it("a push between pointerdown and pointerup still fires Stop, then catches up", async () => {
    const r = job("routine:r:1", { routine: "r" });
    const { box, b, onStop, open } = mount([r]);
    open("routine:r:1");
    const stop = box.querySelector<HTMLButtonElement>(".bean-bubble-stop")!;
    press(stop);
    b.update([{ ...r, line: "step two" }, job("delegate:1", { kind: "delegate", steps: undefined })]);
    expect(stop.isConnected).toBe(true); // the DOM wasn't touched
    lift(stop);
    expect(onStop).toHaveBeenCalledExactlyOnceWith("r", "routine:r:1");
    await new Promise((res) => setTimeout(res));
    expect(box.textContent).toContain("step two"); // caught up; the new bubble waits for pointerleave
    box.querySelector(".bean-bubble-stack")!.dispatchEvent(new Event("pointerleave"));
    expect(box.querySelector('.bean-bubble[data-id="delegate:1"]')).not.toBeNull();
  });

  it("a push between pointerdown and pointerup still opens a memory bubble", () => {
    const box = document.createElement("div");
    document.body.append(box);
    const onMemory = vi.fn();
    const b = createTaskBubbles(box, () => {}, () => {}, onMemory);
    const memory = job("memory:batch", { kind: "memory", state: "done", steps: undefined });
    b.update([memory]);
    const node = box.querySelector<HTMLElement>('.bean-bubble[data-id="memory:batch"]')!;
    press(node);
    b.update([memory, job("chat:1", { kind: "chat", steps: undefined })]);
    b.setLayout(true, undefined);
    lift(node);
    expect(onMemory).toHaveBeenCalledOnce();
  });

  it("a missed pointerup can't freeze the stack: pointercancel releases it", async () => {
    const { box, b } = mount([job("chat:1", { kind: "chat", steps: undefined })]);
    const stack = box.querySelector<HTMLElement>(".bean-bubble-stack")!;
    stack.dispatchEvent(new Event("pointerdown"));
    b.update([]);
    expect(box.querySelectorAll(".bean-bubble")).toHaveLength(1);
    window.dispatchEvent(new Event("pointercancel"));
    await new Promise((res) => setTimeout(res));
    expect(box.querySelectorAll(".bean-bubble")).toHaveLength(1); // still hovered: held, reads done
    stack.dispatchEvent(new Event("pointerleave"));
    expect(box.querySelectorAll(".bean-bubble")).toHaveLength(0);
  });

  it("an expanded sprout never folds into +N more: an older bubble folds instead, and Stop stays", () => {
    const others = [1, 2, 3, 4].map((n) => job(`delegate:${n}`, { kind: "delegate", steps: undefined }));
    const r = job("routine:r:1", { routine: "r" });
    const { box, b, open } = mount([r, ...others.slice(0, 3)]);
    open("routine:r:1");
    b.update([r, ...others]); // pointer not held: the sprout is now the oldest of five
    const ids = [...box.querySelectorAll<HTMLElement>(".bean-bubble")].map((n) => n.dataset.id);
    expect(ids).toEqual(["routine:r:1", "delegate:2", "delegate:3", "delegate:4"]);
    expect(box.querySelector(".bean-bubble-more")!.textContent).toBe("+1 more");
    expect(box.querySelector(".bean-bubble-stop")).not.toBeNull();
  });

  it("a click beside Stop (its reserved room) doesn't collapse the bubble", () => {
    const { box, onStop, open } = mount([job("routine:r:1", { routine: "r" })]);
    open("routine:r:1");
    box.querySelector<HTMLElement>(".bean-bubble-stop-room")!.click();
    expect(box.querySelector(".bean-bubble-stop")).not.toBeNull();
    expect(onStop).not.toHaveBeenCalled();
  });
});

test("a standalone failure (kind bot) expands to show its detail instead of navigating (#1068)", () => {
  const { box, open } = mount([job("bot:failed", {
    kind: "bot", name: "Sprouts", state: "failed", steps: undefined, step: undefined,
    line: "Couldn't start the Teams bot", detail: 'Check teams.json',
  })]);
  const el = (): HTMLElement => box.querySelector<HTMLElement>('.bean-bubble[data-id="bot:failed"]')!;
  expect(el().getAttribute("aria-expanded")).toBe("false");
  open("bot:failed");
  expect(el().getAttribute("aria-expanded")).toBe("true");
  expect(el().querySelector(".bean-bubble-note")?.textContent).toBe('Check teams.json');
});

describe("liveBadgeAgent", () => {
  const job = (p: Partial<TaskJob>): TaskJob => ({ id: "j", kind: "live", name: "", line: "", detail: "", startedAt: 0, state: "running", ...p });

  it("wears the newest running desktop session's agent, and clears on end or crash", () => {
    expect(liveBadgeAgent([job({ agent: "claude", startedAt: 1 }), job({ agent: "codex", startedAt: 2 })])).toBe("codex");
    expect(liveBadgeAgent([job({ agent: "claude", state: "done" }), job({ agent: "codex", state: "failed" })])).toBeUndefined();
  });

  it("ignores chatops live sessions (reported as delegate jobs)", () => {
    expect(liveBadgeAgent([job({ kind: "delegate", name: "proj · live" })])).toBeUndefined();
  });
});

describe("Home bubble (#961)", () => {
  const home = (count: number): TaskJob => homeJob(count, "Bean", 0);
  const setup = (jobs: TaskJob[]) => {
    const box = document.createElement("div");
    document.body.append(box);
    const onDismiss = vi.fn();
    const onOpenHome = vi.fn();
    const b = createTaskBubbles(box, () => {}, onDismiss, () => {}, () => {}, () => {}, () => {}, onOpenHome);
    b.update(jobs);
    return { box, b, onDismiss, onOpenHome };
  };

  it("reads the count with no spinner or clock; a click opens Home and dismisses nothing", () => {
    const { box, b, onDismiss, onOpenHome } = setup([home(3)]);
    const el = box.querySelector<HTMLElement>(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)!;
    expect(el.textContent).toContain("Bean has 3 posts for you");
    expect(el.querySelector(".bean-bubble-meta")!.textContent).toBe("");
    expect(el.querySelector(".bean-bubble-icon--home")).not.toBeNull();
    expect(b.running()).toBe(false);
    el.click();
    el.click();
    expect(onOpenHome).toHaveBeenCalledTimes(2);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("a click ends the pointer hold, so main dropping the drained bubble renders at once (#970)", () => {
    const { box, b, onDismiss, onOpenHome } = setup([home(2), job("a", {})]);
    const stack = box.querySelector(".bean-bubble-stack")!;
    stack.dispatchEvent(new Event("pointermove"));
    box.querySelector<HTMLElement>(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)!.click();
    expect(onOpenHome).toHaveBeenCalledTimes(1);
    b.update([job("a", {})]);
    expect(box.querySelector(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)).toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("a stack that lands under a still pointer doesn't hold: only movement does (#970)", () => {
    const { box, b } = setup([job("a", {})]);
    box.querySelector(".bean-bubble-stack")!.dispatchEvent(new Event("pointerenter"));
    b.update([job("a", {}), home(1)]);
    expect(box.querySelector(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)).not.toBeNull();
  });

  it("with four other jobs, newest-slot Home stays visible; folded, the pill counts its posts and keeps the failure count", () => {
    const failed = job("err", { kind: "chat", state: "failed" });
    const others = [failed, job("a", {}), job("b", {}), job("c", {})];
    const shown = setup([...others, home(2)]);
    expect(shown.box.querySelector(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)).not.toBeNull();
    expect(shown.box.querySelector(".bean-bubble-more")!.textContent).toBe("+1 more · 1 failed");
    document.body.innerHTML = "";
    const folded = setup([home(2), ...others]);
    expect(folded.box.querySelector(`.bean-bubble[data-id="${HOME_JOB_ID}"]`)).toBeNull();
    expect(folded.box.querySelector(".bean-bubble-more")!.textContent).toBe("+1 more · 2 posts");
    document.body.innerHTML = "";
    const both = setup([failed, home(1), job("a", {}), job("b", {}), job("c", {}), job("d", {})]);
    expect(both.box.querySelector(".bean-bubble-more")!.textContent).toBe("+2 more · 1 failed · 1 post");
  });
});

test("closed menu tiles stay pointer-events:none so they cannot steal clicks over status bubbles", () => {
  // Load in avatar.html's exact link order: bubble-menu.css before drag-bloom.css.
  const style = document.createElement("style");
  style.textContent = [
    readFileSync(join(import.meta.dirname, "../src/renderer/bubble-menu.css"), "utf8"),
    readFileSync(join(import.meta.dirname, "../src/renderer/drag-bloom.css"), "utf8"),
  ].join("\n");
  document.head.append(style);
  try {
    const menu = document.createElement("div");
    menu.className = "bean-menu";
    menu.innerHTML = '<div class="bean-tile-scroll"><div class="bean-tile-stack"><button type="button" class="bean-petal bean-petal--menu" data-kind="chat">Chat</button></div></div>';
    document.body.append(menu);
    const tile = menu.querySelector<HTMLButtonElement>(".bean-petal--menu")!;
    expect(getComputedStyle(tile).pointerEvents).toBe("none");
    menu.classList.add("bean-menu--open");
    expect(getComputedStyle(tile).pointerEvents).toBe("auto");
    menu.classList.remove("bean-menu--open");
    expect(getComputedStyle(tile).pointerEvents).toBe("none");
  } finally { style.remove(); }
});
