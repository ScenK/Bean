import { apnsFile, phonesFile } from "@bean/core";
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { createApns, readApnsKey, readPrivateFile, type ApnsDeps, type ApnsKey, type ApnsResult, type PushFailure } from "./apns.js";
import { coreName } from "./chat-rooms.js";
import { guard, mobileDevice, pushTokenGuard, uuidGuard, type BridgeRole, type MobileDevice, type PushRegister, type PushStatus, type PushTestResult } from "./contract.js";

// The phones that asked to be told things (#1978), in `~/.bean/phones.json`: kept, since the time to push is when no phone is attached.

export interface Phone {
  /** The paired install (`key:<uuid>`), as `attachments.installOf` says it. */
  shellId: string;
  /** Which kind of Bean it registered with. Turning the Mac's switch off forgets only the Mac app's. */
  ownerRole: BridgeRole;
  /** Apple's address of the app on that phone. */
  token: string;
  /** What the phone calls this Bean: handed back in each push, so a tap opens the right one. */
  mac: string;
  device: MobileDevice;
  registeredAt: number;
  /** New with every registration: what Apple says of an earlier one leaves this one alone. */
  version: string;
}

export const MAX_PHONES = 10;
const MAX_FILE = 64 * 1024;
const phoneGuard = guard.shape({
  shellId: guard.str, ownerRole: guard.oneOf("desktop", "headless"), token: pushTokenGuard, mac: uuidGuard, device: guard.oneOf("ios", "ipad"),
  registeredAt: guard.num, version: guard.str,
});

/** The file. Every change is read, made and written in one go, with nothing awaited between. */
export function createPhones(file: string, now: () => number = Date.now) {
  /** The Mac app's phones are forgotten, though the file couldn't be changed yet. */
  let owed = false;
  /** undefined = no file. One that can't be made out has no phones: each registers again as its app opens. */
  const read = (): Phone[] | undefined => {
    let text: string | undefined;
    try { text = readPrivateFile(file, MAX_FILE); } catch (err) { throw new Error(`Can't use ~/.bean/phones.json: ${(err as Error).message}`); }
    if (text === undefined) return undefined;
    let list: unknown;
    try { list = (JSON.parse(text) as { phones?: unknown } | null)?.phones; } catch { /* none */ }
    return (Array.isArray(list) ? list.filter((p): p is Phone => phoneGuard(p)) : []).filter((p) => !owed || p.ownerRole !== "desktop");
  };
  const save = (phones: Phone[]): void => {
    if (phones.length === 0) rmSync(file, { force: true });
    else {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify({ phones }), { flag: "wx", mode: 0o600 });
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    }
    owed = false;
  };
  return {
    list: (role: BridgeRole): Phone[] => (read() ?? []).filter((p) => p.ownerRole === role),
    register: (p: Omit<Phone, "registeredAt" | "version">): void => {
      const all = read() ?? [];
      const others = all.filter((o) => o.ownerRole !== p.ownerRole || o.shellId !== p.shellId);
      if (others.some((o) => o.shellId !== p.shellId && o.token === p.token)) throw new Error("Another device key already registered this phone's notifications.");
      if (others.length >= MAX_PHONES) throw new Error(`${MAX_PHONES} phones already get notifications from this Bean.`);
      save([...others, { ...p, registeredAt: now(), version: randomUUID() }]);
    },
    unregister: (role: BridgeRole, shellId: string): void => {
      const all = read() ?? [];
      const kept = all.filter((p) => p.ownerRole !== role || p.shellId !== shellId);
      if (kept.length < all.length) save(kept);
    },
    /** Apple says this registration is dead, `since` then: one made later stays. */
    drop: (version: string, since?: number): void => {
      const all = read() ?? [];
      const kept = all.filter((p) => p.version !== version || (since !== undefined && p.registeredAt > since));
      if (kept.length < all.length) save(kept);
    },
    /** Forgets the phones the Mac app let in. They are gone for this process even when it throws. */
    wipeDesktop: (): void => {
      owed = true;
      const all = read();
      if (all) save(all); else owed = false;
    },
  };
}

export interface PhonePushDeps {
  dir: string;
  /** What this process is: it tells, counts and tests only the phones registered with its kind. */
  role: BridgeRole;
  /** Phones may be told things now: this process holds the lease and, on a Mac, its switch is on. */
  allowed: () => boolean;
  /** Tests only. */
  apns?: ApnsDeps;
}

const OFF = "Bean isn't serving your devices right now.";

export function createPhonePush({ dir, role, allowed, apns: apnsDeps }: PhonePushDeps) {
  const phones = createPhones(phonesFile(dir), apnsDeps?.now);
  const apns = createApns(apnsDeps);
  /** In memory only. */
  let lastFailure: { reason: PushFailure; at: number } | undefined;
  /** One more with each `stop`: what was sent before changes nothing after it. */
  let epoch = 0;
  let testing: Promise<PushTestResult> | undefined;

  const key = (): ApnsKey | undefined => readApnsKey(apnsFile(dir)); // read each time: adding or changing it needs no restart
  const push = async (k: ApnsKey, p: Phone, payload: object, still?: () => boolean): Promise<ApnsResult> => {
    const mine = epoch;
    const goes = still && (() => mine === epoch && allowed() && phones.list(role).some((o) => o.version === p.version) && still());
    const before = lastFailure;
    const r = await apns.send(k, p.token, payload, goes);
    if (mine !== epoch) return { ok: false };
    if (r.ok) {
      if (lastFailure === before) lastFailure = undefined; // one that failed meanwhile is news
    } else if (r.reason) {
      lastFailure = { reason: r.reason, at: (apnsDeps?.now ?? Date.now)() };
      if (r.gone) {
        try { phones.drop(p.version, r.gone.since); } catch (err) { console.error("bean: couldn't forget a phone Apple says is gone:", (err as Error).message); }
      }
    }
    return r;
  };

  const test = async (): Promise<PushTestResult> => {
    if (!allowed()) return { sent: 0, total: 0, error: OFF };
    const to = phones.list(role);
    const total = to.length;
    let k: ApnsKey | undefined;
    try { k = key(); } catch (err) { return { sent: 0, total, error: `Can't use ~/.bean/apns.json: ${(err as Error).message}` }; }
    if (!k) return { sent: 0, total, error: "No Apple key" };
    if (total === 0) return { sent: 0, total, error: "No phones registered" };
    const alert = { title: "Bean", body: `Test notification from ${coreName()}.` };
    const results = await Promise.all(to.map((p) => push(k, p, { aps: { alert, sound: "default" }, mac: p.mac, open: { kind: "home" } })));
    const failed = results.find((r) => !r.ok);
    return { sent: results.filter((r) => r.ok).length, total, ...(failed && !failed.ok ? { error: failed.reason ?? OFF } : {}) };
  };

  return {
    /** The phones that can be told something now; none without a key that works (Settings says why). */
    reachable: (): Phone[] => {
      try { return allowed() && key() ? phones.list(role) : []; } catch { return []; }
    },
    /** One push to one of `reachable`, unless by the time it goes out the phone registered anew, devices were shut out, or `still` says no. */
    tell: async (p: Phone, payload: object, still: () => boolean): Promise<void> => {
      const k = key();
      if (k) await push(k, p, payload, still);
    },
    /** Nothing is awaited between the check and the write, so a switch turned off can't be followed by a phone still coming in. */
    register: (who: { shellId: string; device: MobileDevice }, { token, mac }: PushRegister): { ok: true } => {
      if (!allowed()) throw new Error(OFF);
      phones.register({ shellId: who.shellId, device: who.device, ownerRole: role, token, mac });
      return { ok: true };
    },
    unregister: (shellId: string): { ok: true } => {
      if (!allowed()) throw new Error(OFF);
      phones.unregister(role, shellId);
      return { ok: true };
    },
    status: (): PushStatus => {
      let state: PushStatus["key"];
      try { state = key() ? "ready" : "missing"; } catch (err) { state = { error: (err as Error).message }; }
      return { key: state, phoneCount: phones.list(role).length, ...(lastFailure ? { lastFailure } : {}) };
    },
    /** A second click while one is out gets the same answer. */
    test: (): Promise<PushTestResult> => (testing ??= test().finally(() => { testing = undefined; })),
    /** Devices are shut out: every push that is out ends. `wipe` = the Mac's switch was turned off, so its phones are forgotten; throws
     * when the file couldn't be changed. */
    stop: ({ wipe }: { wipe: boolean }): void => {
      epoch++;
      apns.abort();
      if (!wipe) return;
      lastFailure = undefined;
      phones.wipeDesktop();
    },
  };
}

export type PhonePush = ReturnType<typeof createPhonePush>;

export const PHONE_ONLY = "Only a paired iPhone or iPad registers for notifications.";
/** The phone or tablet an install is; undefined unless its SSH key says so (`key:` = paired, and a pairing pins the device). */
export const pairedPhone = (install: string, device: unknown): { shellId: string; device: MobileDevice } | undefined =>
  (install.startsWith("key:") && mobileDevice(device) ? { shellId: install, device } : undefined);
