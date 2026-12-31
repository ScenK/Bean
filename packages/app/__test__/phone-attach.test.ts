import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkHandshake } from "@bean/host";
import { SWITCH_OFF, switchCode } from "../src/attach-bridge.js";
import { createDeviceAccess, hostKeyFingerprint, macRemoteHandshake, NOT_FORGOTTEN, NOT_SAVED, phoneAttachFile, probeRemoteLogin, saveSwitch, type DeviceAccessDeps } from "../src/phone-attach.js";
import { MOVE_APP } from "../src/phone-key.js";

const SETTINGS = 5;
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f";
let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-switch-")); file = phoneAttachFile(dir); });

describe("the switch file", () => {
  it("is what the bridge reads: 0600, whole, nothing left beside it", async () => {
    expect(switchCode(file)).toBe(SWITCH_OFF);
    await saveSwitch(file, true);
    expect(switchCode(file)).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await saveSwitch(file, false);
    expect([switchCode(file), readdirSync(dir)]).toEqual([SWITCH_OFF, ["phone-attach.json"]]);
  });

  it("never replaces a link or a file others can write to", async () => {
    const other = join(dir, "other.json");
    writeFileSync(other, "{}");
    symlinkSync(other, file);
    await expect(saveSwitch(file, true)).rejects.toThrow(/can trust/);
    expect(readFileSync(other, "utf8")).toBe("{}");
    chmodSync(other, 0o666);
    await expect(saveSwitch(other, true)).rejects.toThrow(/can trust/);
    expect(switchCode(other)).not.toBe(0);
  });
});

describe("what this Mac says of its SSH", () => {
  it("the Ed25519 host key's fingerprint, as ssh-keygen prints it; none without a key", async () => {
    const pub = join(dir, "k.pub");
    writeFileSync(pub, `${KEY} root@mac\n`);
    const { execFileSync } = await import("node:child_process");
    const said = execFileSync("ssh-keygen", ["-E", "sha256", "-lf", pub], { encoding: "utf8" });
    expect(said).toContain(await hostKeyFingerprint(pub));
    expect(await hostKeyFingerprint(join(dir, "none"))).toBeUndefined();
  });

  it("Remote Login: on when something answers, off when refused", async () => {
    const server = createServer((s) => s.destroy());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(await probeRemoteLogin(port)).toBe("on");
    await new Promise((r) => server.close(r));
    expect(await probeRemoteLogin(port)).toBe("off");
  });

  it("the handshake for devices: the app's, no Mac-only capability, no update ops", () => {
    const h = macRemoteHandshake("1.2.3");
    expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toMatchObject({ ok: true });
    expect(h).toMatchObject({ app: true, capabilities: [], desktopNotify: true, textDocuments: true, handoffCheck: true, workRows: true, tz: expect.any(String) });
    expect(h.ops).toContain("roomSend");
    expect(h.ops!.filter((op) => op.startsWith("coreUpdate"))).toEqual([]);
  });
});

describe("device access", () => {
  const setup = (over: Partial<DeviceAccessDeps> = {}, held = true) => {
    const log: string[] = [];
    const w = { held, log, privates: [] as { chatId: string; owner: string }[] };
    const access = createDeviceAccess({
      file, leaseHolder: () => "installed bean-core", isSettings: (s) => s === SETTINGS, listen: vi.fn(),
      pairing: () => ({ exec: "/Applications/Bean.app/Contents/MacOS/Bean", attach: "/Applications/Bean.app/Contents/Resources/attach.cjs", packaged: true, inApplications: true }),
      fingerprint: async () => "SHA256:x", remoteLogin: async () => "on",
      host: {
        openRemote: () => { log.push("open"); }, schedulerLease: { held: () => w.held },
        shutdownRemote: async (why, opts) => {
          log.push(`shutdown ${why}${opts?.wipe ? " wipe" : ""}`);
          try { await opts?.persistOff?.(); return {}; } catch (err) { return { saveError: err as Error }; }
        },
        attachments: { seen: () => [{ id: "key:p", device: "ios", connected: true }, { id: "key:t", device: "ipad", connected: false, leftAt: 5 }], deviceOf: () => "ios" },
        chatRooms: { remotePrivates: () => w.privates },
      },
      ...over,
    });
    return { access, w };
  };

  it("off by default; on opens and is saved, off is saved through the shutdown and wipes", async () => {
    const { access, w } = setup();
    access.lease(true);
    expect(w.log).toEqual([]); // never turned on: nothing to open or wipe
    expect(await access.set(SETTINGS, true)).toEqual({});
    expect(await access.status(SETTINGS)).toMatchObject({
      enabled: true, remoteLogin: "on", fingerprint: "SHA256:x", privateOn: [],
      devices: [{ name: "iPhone", connected: true }, { name: "iPad", connected: false, leftAt: 5 }],
    });
    w.privates = [{ chatId: "a", owner: "key:p" }, { chatId: "b", owner: "key:p" }];
    expect((await access.status(SETTINGS)).privateOn).toEqual(["iPhone"]);
    expect(await access.set(SETTINGS, false)).toEqual({});
    expect(switchCode(file)).toBe(SWITCH_OFF);
    expect(w.log).toEqual(["open", "shutdown switched off wipe"]);
  });

  it("clicks are taken in order", async () => {
    const { access, w } = setup();
    await Promise.all([access.set(SETTINGS, true), access.set(SETTINGS, false), access.set(SETTINGS, true)]);
    expect(w.log).toEqual(["open", "shutdown switched off wipe", "open"]);
    expect(switchCode(file)).toBe(0);
  });

  it("the lease: on opens, explicitly off wipes what is stale, losing it or quitting never saves off", async () => {
    await saveSwitch(file, true);
    const { access, w } = setup();
    access.lease(true);
    access.lease(false);
    access.stop();
    access.stop();
    access.lease(true); // too late
    expect(w.log).toEqual(["open", "shutdown lease lost", "shutdown quit"]);
    expect(switchCode(file)).toBe(0);
    await saveSwitch(file, false);
    const off = setup();
    off.access.lease(true);
    expect(off.w.log).toEqual(["shutdown off at start wipe"]);
    for (const unsaid of ["{}", "null", '{"enabled":0}']) {
      writeFileSync(file, unsaid);
      const { access: a, w: seen } = setup();
      a.lease(true);
      expect(seen.log, unsaid).toEqual([]); // off, but nobody turned it off
    }
  });

  it("an off that can't be saved says so", async () => {
    const { access } = setup();
    await access.set(SETTINGS, true);
    chmodSync(dir, 0o500);
    try { expect(await access.set(SETTINGS, false)).toEqual({ error: NOT_SAVED }); } finally { chmodSync(dir, 0o700); }
  });

  it("phones that couldn't be forgotten are said (#1978)", async () => {
    const { access } = setup();
    await access.set(SETTINGS, true);
    const failing = setup({ host: { openRemote: () => {}, schedulerLease: { held: () => true }, shutdownRemote: async () => ({ wipeError: new Error("x") }), attachments: { seen: () => [], deviceOf: () => undefined }, chatRooms: { remotePrivates: () => [] } } });
    expect(await failing.access.set(SETTINGS, false)).toEqual({ error: NOT_FORGOTTEN });
  });

  it("another Bean holds the data directory: said, and nothing changes here", async () => {
    const { access, w } = setup({}, false);
    expect(await access.status(SETTINGS)).toMatchObject({ enabled: false, blocked: "bean-core", devices: [] });
    await expect(access.set(SETTINGS, true)).rejects.toThrow(/Another Bean/);
    await expect(access.pairingCommand(SETTINGS, KEY, "ios")).rejects.toThrow(/Another Bean/);
    expect(w.log).toEqual([]);
    expect(await setup({ leaseHolder: () => undefined }, false).access.status(SETTINGS)).toMatchObject({ blocked: "other" });
  });

  it("only the Settings window may ask, with well-formed arguments", async () => {
    const { access, w } = setup();
    await expect(access.status(6)).rejects.toThrow(/Only Settings/);
    await expect(access.set(6, true)).rejects.toThrow(/Only Settings/);
    await expect(access.pairingCommand(6, KEY, "ios")).rejects.toThrow(/Only Settings/);
    for (const bad of ["yes", 1, null, undefined]) await expect(access.set(SETTINGS, bad)).rejects.toThrow(/on or off/);
    expect(await access.pairingCommand(SETTINGS, KEY, "ios")).toEqual({ error: expect.stringMatching(/first/) }); // off
    await access.set(SETTINGS, true);
    for (const [k, d] of [[1, "ios"], [KEY, "toaster"], [KEY, "toString"], [KEY, undefined]]) await expect(access.pairingCommand(SETTINGS, k, d)).rejects.toThrow(/Malformed/);
    expect(await access.pairingCommand(SETTINGS, "nope", "ios")).toEqual({ error: expect.stringMatching(/public key/) });
    expect(await access.pairingCommand(SETTINGS, ` ${KEY}\n`, "ios")).toEqual({ command: expect.stringContaining(file) });
    expect(w.log).toEqual(["open"]);
  });

  it("no pairing without a host key, or from a disk image", async () => {
    await saveSwitch(file, true);
    expect(await setup({ fingerprint: async () => undefined }).access.pairingCommand(SETTINGS, KEY, "ios")).toEqual({ error: expect.stringMatching(/host key/) });
    const dmg = setup({ pairing: () => ({ exec: "/Volumes/Bean/Bean", attach: "/Volumes/Bean/a.cjs", packaged: true, inApplications: false }) });
    expect(await dmg.access.pairingCommand(SETTINGS, KEY, "ios")).toEqual({ error: MOVE_APP });
  });
});
