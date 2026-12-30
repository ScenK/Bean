import { expect, it, vi } from "vitest";
import { argsOk, REMOTE_OPS } from "@bean/host";
import { IPC } from "../src/channels.js";

const sent = vi.hoisted(() => ({ calls: [] as unknown[][], bean: {} as Record<string, (...args: unknown[]) => unknown> }));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (_: string, api: typeof sent.bean) => { sent.bean = api; } },
  ipcRenderer: { invoke: async (...args: unknown[]) => { sent.calls.push(args); }, send: () => {}, on: () => {} },
  webUtils: {},
}));

const ref = { chatId: "a0000000-0000-4000-8000-000000000001", cardId: "c" };
const row = { userRowId: "u" };
const draft = { title: "t", body: "b" };

// #1890: a call about a room names its card last. JSON turns a skipped argument before it into null, which a core refuses.
it("what the preload sends still passes the core's guards once it was JSON, with and without a room's reference", async () => {
  await import("../src/preload.js");
  for (const [name, args, wire] of [
    ["liveSend", ["s", "t", "m", undefined, row], ["s", "t", "m", [], row]],
    ["liveSend", ["s", "t", "m"], ["s", "t", "m"]],
    ["saveNote", [draft, undefined, ref], [draft, [], ref]],
    ["saveNote", [draft], [draft]],
    ["chatSproutRun", ["r", "t", "m", undefined, "c"], ["r", "t", "m", false, "c"]],
    ["chatSproutRun", ["r", "t", "m", true, "c"], ["r", "t", "m", true, "c"]],
    ["chatSproutRun", ["r", "t", "m"], ["r", "t", "m"]],
    ["chatTodoDispatch", ["r", "x", "run", "t", "m", undefined, "c"], ["r", "x", "run", "t", "m", false, "c"]],
    ["chatTodoDispatch", ["r", "x", "run", "t", "m", "job", "c"], ["r", "x", "run", "t", "m", "job", "c"]],
    ["routinesCheckNow", ["r", undefined, ref], ["r", false, ref]],
    ["routinesCheckNow", ["r"], ["r"]],
    ["saveSkill", ["n", "b", ref], ["n", "b", ref]],
    ["routinesRunOnce", ["r", { input: "x" }], undefined],
    ["planStart", [{}, "m", "c"], undefined],
  ] as const) {
    sent.calls.length = 0;
    await sent.bean[name]!(...args);
    const [channel, ...got] = sent.calls[0]!;
    const json = JSON.parse(JSON.stringify(got)) as unknown[];
    expect(channel).toBe(IPC[name]);
    expect(json, name).not.toContain(null);
    if (!wire) continue;
    expect(json, name).toEqual(wire);
    expect(argsOk(REMOTE_OPS[name].args, json), name).toBe(true);
  }
});
