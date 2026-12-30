// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Capabilities } from "../src/renderer/shared/capabilities.js";

// #1531: support(op) is three-state — "unknown" until the status and the handshake land — and the
// handshake is re-read on every attach, the last one kept through a reconnect.
describe("useCapabilities().support", () => {
  let statusCb: ((s: unknown) => void) | undefined;
  let answerStatus!: (s: unknown) => void;
  let handshakes: Array<(h: unknown) => void>;
  let root: HTMLDivElement;
  let caps!: Capabilities;
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const hs = (core: string, ops?: string[]) => ({ contract: 9, core, platform: "linux", capabilities: [], ...(ops ? { ops } : {}), tz: "UTC" });

  beforeEach(async () => {
    vi.resetModules();
    handshakes = [];
    statusCb = undefined;
    (window as unknown as { bean: unknown }).bean = {
      coreStatus: () => new Promise((r) => { answerStatus = r; }),
      onCoreStatus: (cb: (s: unknown) => void) => { statusCb = cb; },
      handshake: () => new Promise((r) => { handshakes.push(r); }),
      getAppInfo: async () => ({ version: "2.0.0" }),
    };
    const { useCapabilities } = await import("../src/renderer/shared/capabilities.js");
    const Probe = (): null => { caps = useCapabilities(); return null; };
    root = document.createElement("div");
    await act(async () => { render(h(Probe, {}), root); });
  });
  afterEach(() => { render(null, root); });

  it("is unknown until status and handshake land, then intersects the core's ops with the shell's", async () => {
    expect(caps.support("getModel")).toBe("unknown");
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    expect(caps.support("getModel")).toBe("unknown"); // the handshake hasn't answered
    expect(handshakes).toHaveLength(1);
    handshakes[0]!(hs("1.0.0", ["getModel", "futureOp", "boardList"]));
    await flush();
    expect(caps.support("getModel")).toBe("yes");
    expect(caps.support("boardList")).toBe("yes");
    expect(caps.support("translate")).toBe("no"); // not in the core's ops
    expect(caps.support("futureOp")).toBe("no"); // the core runs it; this shell can't send it
    expect(caps.coreBehind).toBe(true);
    expect(caps.tz).toBe("UTC");
  });

  it("an older core without ops gets the legacy v9 set; explicit [] grants none", async () => {
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    handshakes[0]!(hs("2.0.0"));
    await flush();
    expect(caps.support("translate")).toBe("yes");
    expect(caps.support("boardList")).toBe("no"); // #1668: and so no `force` either
    expect(caps.coreBehind).toBe(false);
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await flush();
    expect(caps.support("translate")).toBe("yes"); // kept through the drop
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
    expect(handshakes).toHaveLength(2); // re-read on the new attach
    handshakes[1]!(hs("2.1.0", []));
    await flush();
    expect(caps.support("translate")).toBe("no");
  });

  it("textDocuments (#1628): unknown until the handshake, then only a core that announces it; a local core always", async () => {
    expect(caps.textDocuments).toBe("unknown");
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    expect(caps.textDocuments).toBe("unknown");
    handshakes[0]!(hs("1.0.0", []));
    await flush();
    expect(caps.textDocuments).toBe("no");
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    handshakes[1]!({ ...hs("2.0.0", []), textDocuments: true });
    await flush();
    expect(caps.textDocuments).toBe("yes");
    await act(async () => { statusCb!({ kind: "local" }); });
    expect(caps.textDocuments).toBe("yes");
  });

  it("handoffCheck (#1740): follows the attached core through an upgrade and a downgrade", async () => {
    const reattach = async (h: object): Promise<void> => {
      await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
      await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
      handshakes.at(-1)!(h);
      await flush();
    };
    expect(caps.handoffCheck).toBe("unknown");
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    expect(caps.handoffCheck).toBe("unknown");
    handshakes[0]!(hs("1.0.0", ["boardList"]));
    await flush();
    expect(caps.handoffCheck).toBe("no"); // boardList alone doesn't mean it takes checks
    await reattach({ ...hs("2.0.0", ["boardList"]), handoffCheck: true });
    expect(caps.handoffCheck).toBe("yes");
    await reattach(hs("1.0.0", ["boardList"]));
    expect(caps.handoffCheck).toBe("no");
    await act(async () => { statusCb!({ kind: "local" }); });
    expect(caps.handoffCheck).toBe("yes");
  });

  it("liveEnd (#1925): having roomCard doesn't mean the core takes the user's End", async () => {
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    handshakes[0]!(hs("1.0.0", ["roomCard", "liveStop"]));
    await flush();
    expect([caps.support("roomCard"), caps.liveEnd]).toEqual(["yes", "no"]);
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    handshakes.at(-1)!({ ...hs("2.0.0", ["roomCard", "liveStop"]), liveEnd: true });
    await flush();
    expect(caps.liveEnd).toBe("yes");
  });

  it("a stale handshake answer is dropped; a local core runs everything", async () => {
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await act(async () => { statusCb!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
    handshakes[1]!(hs("2.0.0", ["getModel"]));
    handshakes[0]!(hs("1.0.0", []));
    await flush();
    expect(caps.support("getModel")).toBe("yes");
    await act(async () => { statusCb!({ kind: "local" }); });
    await flush();
    expect(caps.support("anything")).toBe("yes");
  });

  it("a local core is unknown until its handshake answers; no core is no", async () => {
    answerStatus({ kind: "local" });
    await flush();
    expect(caps.support("listNotes")).toBe("unknown");
    handshakes[0]!(hs("2.0.0"));
    await flush();
    expect(caps.support("listNotes")).toBe("yes");
    await act(async () => { statusCb!({ kind: "none" }); });
    await flush();
    expect(caps.support("listNotes")).toBe("no");
  });

  it("re-reads on a reattach batched into one render, and with no consumer mounted", async () => {
    answerStatus({ kind: "remote", host: "me@box", state: "attached" });
    await flush();
    await act(async () => {
      statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" });
      statusCb!({ kind: "remote", host: "me@box", state: "attached" });
    });
    expect(handshakes).toHaveLength(2);
    render(null, root);
    statusCb!({ kind: "remote", host: "me@box", state: "reconnecting" });
    statusCb!({ kind: "remote", host: "me@box", state: "attached" });
    expect(handshakes).toHaveLength(3);
  });
});
