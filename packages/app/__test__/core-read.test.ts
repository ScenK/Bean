// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { CoreRead } from "../src/renderer/shared/core-read.js";

// #1532: useCoreRead — loading, ready, error with Retry, unsupported only when the core lacks the op,
// and a fresh read on every reattach.
describe("useCoreRead", () => {
  let statusCb: ((s: unknown) => void) | undefined;
  let root: HTMLDivElement;
  let got!: CoreRead<string[]> & { reload: () => void };
  let read: ReturnType<typeof vi.fn>;
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const mount = async (status: unknown, op = "listProjects"): Promise<void> => {
    (window as unknown as { bean: unknown }).bean = {
      coreStatus: async () => status,
      onCoreStatus: (cb: (s: unknown) => void) => { statusCb = cb; },
      handshake: async () => ({ contract: 9, core: "1.0.0", platform: "linux", capabilities: [] }),
      getAppInfo: async () => ({ version: "2.0.0" }),
    };
    const { useCoreRead } = await import("../src/renderer/shared/core-read.js");
    const Probe = (): null => { got = useCoreRead(op, read as () => Promise<string[]>); return null; };
    root = document.createElement("div");
    await act(async () => { render(h(Probe, {}), root); });
  };
  beforeEach(() => { vi.resetModules(); statusCb = undefined; });
  afterEach(() => { act(() => render(null, root)); });

  it("loads, then is ready with the answer", async () => {
    let answer!: (v: string[]) => void;
    read = vi.fn(() => new Promise<string[]>((r) => { answer = r; }));
    await mount({ kind: "local" });
    expect(got.state).toBe("loading");
    await act(async () => { answer(["a"]); });
    expect(got).toMatchObject({ state: "ready", value: ["a"] });
  });

  it("a failed read is an error with Retry (never an empty answer); Retry reads again", async () => {
    read = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'listProjects': Error: registry unreadable")).mockResolvedValue(["a"]);
    await mount({ kind: "local" });
    await flush();
    expect(got).toMatchObject({ state: "error", message: "registry unreadable" });
    await act(async () => { (got as { retry: () => void }).retry(); });
    await flush();
    expect(got).toMatchObject({ state: "ready", value: ["a"] });
  });

  it("a remote core without the op is unsupported and a reattach sends nothing; a core's own refusal reads the same", async () => {
    read = vi.fn(async () => ["a"]);
    await mount({ kind: "remote", host: "me@box", state: "attached" }, "routinesAttempts");
    await flush();
    expect(got.state).toBe("unsupported");
    expect((got as { message: string }).message).toBe("This core is too old for that — update it in About."); // core 1.0.0 < shell 2.0.0
    read.mockClear();
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
    expect(read).not.toHaveBeenCalled();

    read = vi.fn(async () => { throw new Error("listProjects is not allowed over a remote attach."); });
    vi.resetModules();
    await mount({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    expect(got.state).toBe("unsupported");
  });

  it("keeps the answer through a drop and reads again on the reattach", async () => {
    read = vi.fn().mockResolvedValueOnce(["a"]).mockResolvedValue(["b"]);
    await mount({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    expect(got).toMatchObject({ state: "ready", value: ["a"] });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await flush();
    expect(got).toMatchObject({ state: "ready", value: ["a"] });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(got).toMatchObject({ state: "ready", value: ["b"] });
  });
});

describe("coreAwayText", () => {
  it("names the host while reconnecting, the other machine when taken over, nothing while usable", async () => {
    const { coreAwayText } = await import("../src/renderer/shared/core-read.js");
    expect(coreAwayText({ kind: "remote", host: "me@box", state: "reconnecting" })).toBe("Reconnecting to me@box…");
    expect(coreAwayText({ kind: "remote", host: "me@box", state: "revoked" })).toBe("Another machine took over this core.");
    expect(coreAwayText({ kind: "remote", host: "me@box", state: "attached" })).toBeUndefined();
    expect(coreAwayText({ kind: "local" })).toBeUndefined();
  });
});
