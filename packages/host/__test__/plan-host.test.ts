import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { ChatItem, InteractivePlan, PlanUpdate } from "@bean/core";
import { busyLabel } from "../src/core-update.js";
import { createHost } from "../src/host.js";

// #1948: the whole host, one real plan of two commands: whatever it tells by chat, not by window.
test("a waiting plan is told by its chat, counted apart from a running one, and keeps its chat", async () => {
  const [A, M] = ["a0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000001"];
  const dir = mkdtempSync(join(tmpdir(), "bean-plan-host-"));
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "p", path: project }]));
  const quit: (() => void)[] = [];
  const moves: [string, PlanUpdate][] = [];
  const pushes: unknown[][] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: (...p) => { pushes.push(p); }, onPlan: (chatId, e) => { moves.push([chatId, e]); }, onJobs: vi.fn(),
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  try {
    const { chat } = host.handlers;
    const busy = (): string[] => host.coreUpdate.busy().filter((b) => b.kind === "plan").map(busyLabel);
    chat.attach(1, M);
    host.handlers.rooms!.send(1, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), message: "ship it", source: "typed", create: {} });
    await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([])); // no API key: Bean's turn fails
    const room = host.chatRooms.open(A)!;
    const plan: InteractivePlan = { projectPath: project, steps: [{ kind: "command", id: "a", command: "true" }, { kind: "command", id: "b", command: "sleep 30", checkpoint: "push" }] };
    room.apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "card", plan, state: "pending" } as ChatItem] });
    expect(await chat.planStart(1, M, { projectPath: "/elsewhere", steps: [] }, "card")).toEqual({ planId: expect.any(String) });
    await vi.waitFor(() => expect(room.activity.plan).toBe("checkpoint"));
    expect(room.activity).toMatchObject({ working: false, awaiting: true, planNotice: { stepId: "b", step: 2, state: "checkpoint", cause: "system" } });
    const [chatId, at] = moves.at(-1)!;
    expect(chatId).toBe(A);
    expect(at).toMatchObject({ state: "checkpoint", expiresAt: room.meta.plan!.expiresAt });
    expect(pushes.at(-1)).toEqual([M, "plan", { ...at, mountId: M }]);
    expect(busy()).toEqual(["plan 1 chat plan(s) waiting for approval"]);
    expect(chat.history(1).delete(A, { force: true })).toMatchObject({ running: true });

    expect(await chat.planControl(1, M, at.planId, "approve", at.generation, "b")).toEqual({ ok: true });
    await vi.waitFor(() => expect(room.activity).toMatchObject({ working: true, awaiting: false }));
    expect(busy()).toEqual(["plan 1 chat plan(s) running"]);
    expect(await chat.planControl(1, M, at.planId, "stop", 0, "")).toEqual({ ok: true });
    expect(busy()).toEqual([]);
  } finally {
    for (const fn of quit) fn();
  }
});
