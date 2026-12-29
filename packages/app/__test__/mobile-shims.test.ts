import { describe, expect, it, vi } from "vitest";
import * as realCore from "@bean/core";
import * as realHost from "@bean/host";
import * as core from "../src/mobile/core.js";
import { ipcRenderer, pushToPage } from "../src/mobile/electron.js";
import { heldChats } from "../src/mobile/held-chats.js";
import * as host from "../src/mobile/host.js";
import { createLink } from "../src/mobile/link.js";
import { createRemoteCore } from "../src/remote-core.js";

describe("the iOS page's stand-ins for node packages", () => {
  it("stop delivering a push once its listener is removed", () => {
    const fn = vi.fn();
    ipcRenderer.on("c", fn);
    pushToPage("c", 1);
    ipcRenderer.removeListener("c", fn);
    pushToPage("c", 2);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("copy the real values", () => {
    expect(core.MAX_NOTE_IMAGE_BYTES).toBe(realCore.MAX_NOTE_IMAGE_BYTES);
    for (const cli of [...realCore.LIVE_CLIS, "bean", undefined]) expect(core.isLiveCli(cli)).toBe(realCore.isLiveCli(cli));
    expect(host.MAX_IN_FLIGHT).toBe(realHost.MAX_IN_FLIGHT);
    expect(host.MAX_FRAME_BYTES).toBe(realHost.MAX_FRAME_BYTES);
    expect(host.KEEP_REASONS).toEqual(realHost.KEEP_REASONS);
    expect(host.PLAN_CONTROLS).toEqual(realHost.PLAN_CONTROLS);
    expect(Object.keys(host.REMOTE_OPS).sort()).toEqual(Object.keys(realHost.REMOTE_OPS).sort());
  });

  it("ignores a dropped connection's late events", () => {
    const post = vi.fn();
    const link = createLink(post);
    const first = link.spawn();
    const seen: unknown[] = [];
    first.stdout.on("data", (b) => seen.push(b));
    link.receive({ type: "frame", id: 1, body: "a" });
    link.spawn();
    link.receive({ type: "frame", id: 1, body: "late" });
    expect(seen).toEqual(["a"]);
    expect(post).toHaveBeenCalledWith({ type: "open", id: 2 });
  });

  it("reports why a connection closed", () => {
    const onStatus = vi.fn();
    const link = createLink(() => {});
    const c = createRemoteCore({
      label: "mac", shellId: "x", setupCommand: "", onPush: () => {}, onStatus, spawn: link.spawn, retryMs: [60_000],
    });
    c.connect();
    link.receive({ type: "closed", id: 1, why: "Connection refused" });
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: "reconnecting", message: "Connection refused" }));
    c.detach();
  });
});

describe("the chats a killed page left held", () => {
  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };

  it("are released by the next page, and only those", async () => {
    const store = storage();
    const first = heldChats(store, "mac");
    first.mounts.set("a", 1);
    first.mounts.set("b", 1);
    first.mounts.delete("a");
    const next = heldChats(store, "mac");
    next.mounts.set("c", 1);
    const release = vi.fn(async (_id: string) => {});
    next.releaseStale(release);
    await Promise.resolve();
    next.releaseStale(release);
    expect(release.mock.calls).toEqual([["b"]]);
    // Another Mac never held them.
    const other = vi.fn(async (_id: string) => {});
    heldChats(store, "other mac").releaseStale(other);
    expect(other).not.toHaveBeenCalled();
  });

  it("are tried again when the release got no answer", async () => {
    const store = storage();
    heldChats(store, "mac").mounts.set("a", 1);
    heldChats(store, "mac").releaseStale(() => Promise.reject(new Error("offline")));
    await Promise.resolve();
    const release = vi.fn(async (_id: string) => {});
    heldChats(store, "mac").releaseStale(release);
    expect(release).toHaveBeenCalledWith("a");
  });
});
