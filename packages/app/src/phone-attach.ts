import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { buildHandshake, REMOTE_OPS, type DeviceKind, type Handshake, type Host, type RemoteDeps, type RemoteServer } from "@bean/host";
import { SWITCH_OFF, switchCode } from "./attach-bridge.js";
import { DEVICE_NAMES, deviceName, type DeviceAccess } from "./channels.js";
import { pairingCommand, type PairingDeps } from "./phone-key.js";

// "Allow my other devices to connect" (#1977): the switch file the packaged bridge (attach-bridge.ts) reads too, and the Mac app's own
// listener, which is up only while the switch is on and this app holds the scheduler lease.

export const phoneAttachFile = (userDataDir: string): string => join(userDataDir, "phone-attach.json");

const mine = (uid: number): boolean => uid === process.getuid?.();

/** Write-then-rename, 0600. Refuses to replace what isn't this user's own plain file: something else put it there. */
export async function saveSwitch(file: string, enabled: boolean): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || !mine(st.uid) || (st.mode & 0o022) !== 0)) throw new Error(`${file} isn't a file Bean can trust. Remove it, then try again.`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ enabled }), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** The file says off itself; a missing one, or one without the answer, only counts as off. */
const savedOff = (file: string): boolean => {
  try { return (JSON.parse(readFileSync(file, "utf8")) as { enabled?: unknown } | null)?.enabled === false; } catch { return false; }
};

/** What a device is told: never the local windows' handshake. It gets none of this Mac's own controls, and can't update the app. */
export const macRemoteHandshake = (version: string): Handshake => buildHandshake(version, process.platform, [], {
  ops: Object.keys(REMOTE_OPS).filter((op) => op !== "coreUpdateStatus" && op !== "coreUpdateApply"),
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone, desktopNotify: true, textDocuments: true, handoffCheck: true, workRows: true, app: true,
});

/** This Mac's SSH host key as a phone shows it; undefined until Remote Login has made one. */
export async function hostKeyFingerprint(file = "/etc/ssh/ssh_host_ed25519_key.pub"): Promise<string | undefined> {
  try {
    const [type, b64] = (await readFile(file, "utf8")).trim().split(/\s+/);
    if (type !== "ssh-ed25519" || !b64) return undefined;
    return `SHA256:${createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "")}`;
  } catch { return undefined; }
}

/** Whether anything answers on this Mac's SSH port. */
export const probeRemoteLogin = (port = 22): Promise<DeviceAccess["remoteLogin"]> => new Promise((resolve) => {
  const sock = connect({ host: "127.0.0.1", port });
  const done = (r: DeviceAccess["remoteLogin"]): void => { sock.destroy(); resolve(r); };
  sock.setTimeout(1_000, () => done("unknown"));
  sock.once("connect", () => done("on"));
  sock.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED" ? "off" : "unknown"));
});

export const NOT_SAVED = "Devices are disconnected, but this couldn't be saved. It may turn back on after a restart.";
export const NOT_FORGOTTEN = "Devices are disconnected, but the phones registered for notifications couldn't be removed. Restart Bean to try again.";
const NOT_HERE = "Only Settings on this Mac's own Bean can do that.";

export interface DeviceAccessDeps {
  file: string;
  host: Pick<Host, "openRemote" | "shutdownRemote"> & {
    attachments: Pick<Host["attachments"], "seen" | "deviceOf">; chatRooms: Pick<Host["chatRooms"], "remotePrivates">; schedulerLease: Pick<Host["schedulerLease"], "held">;
  };
  listen: (gate: Pick<RemoteDeps, "held" | "over" | "refusal">) => Promise<RemoteServer>;
  /** Who holds the scheduler lease, while this app doesn't. */
  leaseHolder: () => string | undefined;
  /** The Settings window's client; the only one that may ask. */
  isSettings: (sender: number) => boolean;
  pairing: () => Omit<PairingDeps, "switchFile" | "now">;
  fingerprint?: () => Promise<string | undefined>;
  remoteLogin?: () => Promise<DeviceAccess["remoteLogin"]>;
}

export function createDeviceAccess(deps: DeviceAccessDeps) {
  const { file, host } = deps;
  const fingerprint = deps.fingerprint ?? hostKeyFingerprint;
  const remoteLogin = deps.remoteLogin ?? probeRemoteLogin;
  let problem: string | undefined;
  let quit = false;
  const enabled = (): boolean => switchCode(file) === 0;
  const open = (): void => {
    if (quit) return;
    problem = undefined;
    host.openRemote(deps.listen, (err) => { console.error("bean: devices can't connect", err); problem = err.message; });
  };
  const check = (sender: number): void => { if (!deps.isSettings(sender)) throw new Error(NOT_HERE); };
  const holds = (): void => { if (!host.schedulerLease.held()) throw new Error("Another Bean on this Mac is serving your devices."); };
  let last: Promise<unknown> = Promise.resolve();
  const set = async (on: boolean): Promise<{ error?: string }> => {
    holds(); // again: the lease may have gone while this waited its turn
    if (on) {
      await saveSwitch(file, true);
      open();
      return {};
    }
    const { saveError, wipeError } = await host.shutdownRemote("switched off", { persistOff: () => saveSwitch(file, false), wipe: true });
    problem = undefined;
    return saveError ? { error: NOT_SAVED } : wipeError ? { error: NOT_FORGOTTEN } : {};
  };
  return {
    /** This app holds the lease now, or lost it. */
    lease: (held: boolean): void => {
      if (!held) { void host.shutdownRemote("lease lost"); return; }
      const code = switchCode(file);
      if (code === 0) open();
      // Turned off, and not just never turned on: what devices registered before is stale.
      else if (code === SWITCH_OFF && savedOff(file)) void host.shutdownRemote("off at start", { wipe: true });
    },
    /** Bean quits or relaunches: devices go first, and the switch stays as it is. */
    stop: (): void => {
      if (quit) return;
      quit = true;
      void host.shutdownRemote("quit");
    },
    status: async (sender: number): Promise<DeviceAccess> => {
      check(sender);
      const held = host.schedulerLease.held();
      const [key, login] = await Promise.all([fingerprint(), remoteLogin()]);
      return {
        enabled: enabled(), remoteLogin: login, host: hostname(), user: userInfo().username, ...(key ? { fingerprint: key } : {}),
        ...(held ? {} : { blocked: /bean-core/.test(deps.leaseHolder() ?? "") ? "bean-core" as const : "other" as const }),
        ...(problem ? { problem } : {}),
        devices: held ? host.attachments.seen().map(({ device, connected, leftAt }) => ({ name: deviceName(device), connected, ...(leftAt !== undefined ? { leftAt } : {}) })) : [],
        privateOn: [...new Set(host.chatRooms.remotePrivates().map((p) => deviceName(host.attachments.deviceOf(p.owner))))],
      };
    },
    set: async (sender: number, on: unknown): Promise<{ error?: string }> => {
      check(sender);
      if (typeof on !== "boolean") throw new Error("Device access is either on or off.");
      const mine = last.then(() => set(on));
      last = mine.catch(() => {});
      return mine;
    },
    pairingCommand: async (sender: number, publicKey: unknown, device: unknown): Promise<{ command: string } | { error: string }> => {
      check(sender);
      holds();
      if (!enabled()) return { error: "Allow your other devices to connect first." };
      if (typeof publicKey !== "string" || typeof device !== "string" || !Object.hasOwn(DEVICE_NAMES, device)) throw new Error("Malformed device key request.");
      if (!(await fingerprint())) return { error: "This Mac has no SSH host key yet. Turn on Remote Login first." };
      const r = pairingCommand(publicKey.trim(), device as DeviceKind, { ...deps.pairing(), switchFile: file });
      return "error" in r ? r : { command: r.command };
    },
  };
}
export type DeviceAccessControl = ReturnType<typeof createDeviceAccess>;
