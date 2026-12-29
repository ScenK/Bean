import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { buildHandshake, encodeFrame, frameReader, MAX_IN_FLIGHT } from "@bean/host";
import { IPC } from "../src/channels.js";
import { createRemoteCore, isStopCall, registerRemoteIpc, trimTrailingUndefined, type SshChild } from "../src/remote-core.js";

const SHELL_A = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const MOUNT = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

function child() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  stdin.on("data", frameReader((m) => frames.push(m as Record<string, unknown>), () => {}));
  const kid = { stdin, stdout, stderr: new PassThrough(), on: () => {}, kill: () => {} } as unknown as SshChild;
  return { kid, frames, send: (m: unknown) => stdout.write(encodeFrame(m)!) };
}

async function attachedCore() {
  const c = child();
  const core = createRemoteCore({ label: "me@box", spawn: () => c.kid, shellId: SHELL_A, setupCommand: "x", onPush: () => {}, onStatus: () => {} });
  core.connect();
  c.send({ type: "attached", handshake: buildHandshake("1", "linux", []), generation: 1, clientId: -1 });
  await tick();
  return { core, ...c, calls: () => c.frames.filter((f) => f.type === "call") };
}

describe("remote call wire hygiene (#1531)", () => {
  it("announces its features on attach", async () => {
    const { frames, core } = await attachedCore();
    expect(frames[0]).toMatchObject({ type: "attach", features: ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce", "handover"] });
    core.detach();
  });

  it("drops trailing undefined args but keeps an explicit null", async () => {
    expect(trimTrailingUndefined([1, undefined, undefined])).toEqual([1]);
    expect(trimTrailingUndefined([undefined, null, undefined])).toEqual([undefined, null]);
    const { core, calls } = await attachedCore();
    void core.call("resolveSeed", ["s1", "done", 3, undefined]).catch(() => {});
    void core.call("listNotes", [undefined]).catch(() => {});
    await tick();
    expect(calls().map((f) => f.args)).toEqual([["s1", "done", 3], []]);
    core.detach();
  });

  it("stop controls jump the queue past the in-flight cap, in their own order", async () => {
    expect(isStopCall("planControl", ["p", "stop", 1, "s", MOUNT])).toBe(true);
    expect(isStopCall("planControl", ["p", "pause", 1, "s", MOUNT])).toBe(false);
    expect(isStopCall("chatopsStop", ["discord"])).toBe(true); // #1538: a bot's off switch
    expect(isStopCall("chatopsStart", ["discord"])).toBe(false);
    const { core, calls, send } = await attachedCore();
    for (let i = 0; i < MAX_IN_FLIGHT; i++) void core.call("getModel", []).catch(() => {});
    void core.call("listSkills", []).catch(() => {});
    void core.call("liveStop", ["s1", MOUNT]).catch(() => {});
    void core.call("chatStop", [MOUNT, "t1"]).catch(() => {});
    void core.call("planControl", ["p", "stop", 1, "s", MOUNT]).catch(() => {});
    await tick();
    expect(calls()).toHaveLength(MAX_IN_FLIGHT);
    for (let id = 1; id <= 4; id++) send({ type: "result", id, ok: true, value: "m" });
    await tick();
    expect(calls().slice(MAX_IN_FLIGHT).map((f) => f.op)).toEqual(["liveStop", "chatStop", "planControl", "listSkills"]);
    core.detach();
  });
});

describe("a Stop for a turn still queued (#1531 review)", () => {
  it("drops that turn unsent and fails it, sending neither; a running turn's Stop still jumps the queue", async () => {
    const { core, calls, send } = await attachedCore();
    for (let i = 0; i < MAX_IN_FLIGHT; i++) void core.call("getModel", []).catch(() => {});
    const turn = core.call("chat", [{ history: [], message: "hi", turnId: "t2", delta: [{ key: "k1", role: "user", content: "x" }] }, MOUNT]);
    void core.call("listSkills", []).catch(() => {});
    await expect(core.call("chatStop", [MOUNT, "t2"])).resolves.toBeUndefined();
    await expect(turn).rejects.toThrow(/Stopped before it was sent/); // a failure: Home never acks its delta
    void core.call("chatStop", [MOUNT, "t1"]).catch(() => {}); // the running one
    send({ type: "result", id: 1, ok: true, value: "m" }); // only one slot opens
    await tick();
    expect(calls().slice(MAX_IN_FLIGHT).map((f) => f.op)).toEqual(["chatStop"]);
    send({ type: "result", id: 2, ok: true, value: "m" });
    await tick();
    expect(calls().slice(MAX_IN_FLIGHT).map((f) => f.op)).toEqual(["chatStop", "listSkills"]);
    expect(calls().some((f) => f.op === "chat")).toBe(false);
    core.detach();
  });
});

describe("registerRemoteIpc — live handshake gating (#1531)", () => {
  const setup = (handshake: () => ReturnType<typeof buildHandshake> | undefined, shellVersion = "2.0.0") => {
    const handles = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const ons = new Map<string, (e: { sender: { id: number } }, ...a: unknown[]) => unknown>();
    const call = vi.fn(async () => "ok");
    const mounts = new Map<string, number>();
    registerRemoteIpc(
      { handle: (c, f) => { handles.set(c, f); }, on: (c, f) => { ons.set(c, f); } },
      { core: { call, handshake }, mounts, shellVersion, isChatClient: (id) => id === 7 },
    );
    const invoke = (ch: string, ...a: unknown[]) => Promise.resolve().then(() => handles.get(ch)!({ sender: { id: 7 } }, ...a));
    return { call, mounts, ons, invoke };
  };

  it("offline: forwards (the core's own error wins) and still records the chat's mount", async () => {
    const { call, mounts, invoke } = setup(() => undefined);
    await invoke(IPC.chatAttach, MOUNT);
    expect(mounts.get(MOUNT)).toBe(7);
    expect(call).toHaveBeenCalledWith("chatAttach", [MOUNT]);
  });

  it("an op the attached core doesn't list is refused before sending, with version-aware copy", async () => {
    const older = setup(() => buildHandshake("1.0.0", "linux", [], { ops: ["getModel"] }));
    await expect(older.invoke(IPC.translate, "hi")).rejects.toThrow(/update the core in About/);
    expect(older.call).not.toHaveBeenCalled();
    await expect(older.invoke(IPC.getModel)).resolves.toBe("ok");
    const newer = setup(() => buildHandshake("3.0.0", "linux", [], { ops: [] }));
    await expect(newer.invoke(IPC.getModel)).rejects.toThrow(/getModel isn't available on remote cores yet/);
    // No ops in the handshake: an older v9 core, which runs the legacy set.
    const legacy = setup(() => buildHandshake("1.0.0", "linux", []));
    await expect(legacy.invoke(IPC.translate, "hi")).resolves.toBe("ok");
  });

  it("a send on a channel remote cores lack is logged, not silently dropped", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ons } = setup(() => undefined);
    // Every core channel is remote since #1541: a host-bound one is what a remote core lacks.
    ons.get(IPC.revealInFinder)!({ sender: { id: 7 } }, "/tmp");
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dropped — .*revealInFinder|dropped — .*pathOpen/));
    warn.mockRestore();
  });
});
