import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { connect } from "node:http2";

// Apple's push service (#1978): the core sends straight to Apple, signed with the owner's own key (`~/.bean/apns.json`). Never logs a
// token, the key or a payload.

/** A file only this user can read, whole; undefined = there is none. What it throws is fit to show: never a word of the file. */
export function readPrivateFile(file: string, max: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return undefined;
    throw new Error(code === "ELOOP" ? "it's a link, not a file" : "it can't be opened");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("it isn't a plain file");
    if (process.getuid && st.uid !== process.getuid()) throw new Error("it belongs to another user");
    if ((st.mode & 0o777) !== 0o600) throw new Error("others may be able to read it (run chmod 600 on it)");
    const buf = Buffer.alloc(max + 1);
    let size = 0;
    for (let n = -1; n !== 0 && size <= max; size += n) n = readSync(fd, buf, size, buf.length - size, null);
    if (size > max) throw new Error("it's too big");
    return buf.toString("utf8", 0, size);
  } finally { closeSync(fd); }
}

export interface ApnsKey {
  teamId: string;
  keyId: string;
  /** The app's bundle id. */
  topic: string;
  key: KeyObject;
  /** Changes with the credentials a provider token is made of. */
  id: string;
}

const MAX_KEY_FILE = 16 * 1024;
const APPLE_ID = /^[A-Za-z0-9]{10}$/;
const TOPIC = /^[A-Za-z0-9.-]{1,255}$/;

/** The owner's push key as it is on disk now; undefined = none. Throws why it can't be used. */
export function readApnsKey(file: string): ApnsKey | undefined {
  const text = readPrivateFile(file, MAX_KEY_FILE);
  if (text === undefined) return undefined;
  let v: Record<string, unknown> | null;
  try { v = JSON.parse(text) as typeof v; } catch { throw new Error("it isn't valid JSON"); } // the parser's own words quote the file
  const { teamId, keyId, topic, key } = v ?? {};
  if ([teamId, keyId, topic, key].some((s) => typeof s !== "string" || !s)) throw new Error("it needs teamId, keyId, topic and key");
  if (!APPLE_ID.test(teamId as string) || !APPLE_ID.test(keyId as string)) throw new Error("teamId and keyId are 10 letters and digits each");
  if (!TOPIC.test(topic as string)) throw new Error("topic isn't an app's bundle id");
  let parsed: KeyObject | undefined;
  try { parsed = createPrivateKey(key as string); } catch { /* said below */ }
  if (parsed?.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("key isn't the text of an Apple .p8 key");
  return { teamId: teamId as string, keyId: keyId as string, topic: topic as string, key: parsed, id: JSON.stringify([teamId, keyId, key]) };
}

// shortcut: only apps installed from Xcode have tokens for this host; TestFlight and the App Store need api.push.apple.com, told apart per phone.
const APNS_ORIGIN = "https://api.sandbox.push.apple.com:443";
export const MAX_PUSH_BYTES = 4096;
const MAX_ANSWER_BYTES = 8 * 1024;
const TIMEOUT_MS = 10_000;
/** Apple refuses one over an hour old, and a new one more often than every 20 minutes. */
const JWT_MS = 50 * 60_000;
/** Every phone there can be (`MAX_PHONES`) hears of one thing at once. */
const MAX_AT_ONCE = 10;

/** All a person is told about a push that failed. */
export type PushFailure = "Apple didn't accept the key" | "Couldn't reach Apple" | "That phone no longer accepts notifications" | `Apple returned ${number}`;

export type ApnsResult =
  | { ok: true }
  /** `gone` = Apple says the token is dead, `since` = from when (ms). */
  | { ok: false; reason: PushFailure; gone?: { since?: number } }
  /** `abort` ended it. */
  | { ok: false; reason?: undefined };

export interface ApnsDeps {
  /** Tests only: a server of their own. */
  origin?: string;
  timeoutMs?: number;
  now?: () => number;
}

const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString("base64url");

export function createApns({ origin = APNS_ORIGIN, timeoutMs = TIMEOUT_MS, now = Date.now }: ApnsDeps = {}) {
  let jwt: { id: string; at: number; text: string } | undefined;
  let round = new AbortController();
  let running = 0;
  const waiting: (() => void)[] = [];

  const bearer = (k: ApnsKey): string => {
    const age = jwt && jwt.id === k.id ? now() - jwt.at : -1;
    if (!jwt || age < 0 || age >= JWT_MS) {
      const at = now();
      const body = `${b64({ alg: "ES256", kid: k.keyId })}.${b64({ iss: k.teamId, iat: Math.floor(at / 1000) })}`;
      jwt = { id: k.id, at, text: `${body}.${sign("sha256", Buffer.from(body), { key: k.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}` };
    }
    return jwt.text;
  };

  const judge = (status: number, body: string): ApnsResult => {
    if (status === 200) return { ok: true };
    if (status === 0) return { ok: false, reason: "Couldn't reach Apple" };
    const said = ((): { reason?: unknown; timestamp?: unknown } | null => {
      try { return JSON.parse(body) as { reason?: unknown }; } catch { return null; } // the status says enough
    })();
    // Only an answer that came whole (it parses) forgets a phone: one cut short may have lost its timestamp, and its stream ends like any other.
    if (said && (status === 410 || said.reason === "Unregistered" || said.reason === "BadDeviceToken")) {
      const since = said.timestamp;
      return { ok: false, reason: "That phone no longer accepts notifications", gone: typeof since === "number" && Number.isSafeInteger(since) ? { since } : {} };
    }
    if (said?.reason === "ExpiredProviderToken") jwt = undefined; // this computer's clock is off: the next one is made afresh
    if (status === 403) return { ok: false, reason: "Apple didn't accept the key" };
    return { ok: false, reason: `Apple returned ${status}` };
  };

  // shortcut: a connection per push, fine for one person's phones; keep one open if pushes ever come many a minute.
  const post = (k: ApnsKey, token: string, body: Buffer, signal: AbortSignal): Promise<ApnsResult> => new Promise((resolve) => {
    const authorization = `bearer ${bearer(k)}`;
    const session = connect(origin, { rejectUnauthorized: true });
    let status = 0;
    let answer = "";
    let size = 0;
    let settled = false;
    const settle = (r: ApnsResult): void => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      session.destroy();
      resolve(r);
    };
    const done = (): void => { if (!settled) settle(judge(status, answer)); };
    const aborted = (): void => settle({ ok: false });
    const timer = setTimeout(done, timeoutMs);
    signal.addEventListener("abort", aborted);
    session.on("error", done).on("close", done);
    const req = session.request({
      ":method": "POST", ":path": `/3/device/${token}`, authorization,
      "apns-topic": k.topic, "apns-push-type": "alert", "apns-priority": "10", "content-length": body.length,
    });
    req.on("response", (h) => { status = Number(h[":status"]) || 0; });
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_ANSWER_BYTES) { answer = ""; done(); } else answer += d.toString("latin1");
    });
    req.on("error", done).on("end", done).on("close", done);
    req.end(body);
  });

  return {
    /** One try, never again by itself. Rejects only for a payload Apple would refuse for its size. `still` is asked last, after any wait
     * for a place: false = it isn't sent. */
    send: async (k: ApnsKey, token: string, payload: object, still: () => boolean = () => true): Promise<ApnsResult> => {
      const body = Buffer.from(JSON.stringify(payload));
      if (body.length > MAX_PUSH_BYTES) throw new Error(`A push is at most ${MAX_PUSH_BYTES} bytes.`);
      const { signal } = round;
      if (running >= MAX_AT_ONCE) await new Promise<void>((go) => { waiting.push(go); }); // the one that ends hands its place on
      else running++;
      try {
        return signal.aborted || !still() ? { ok: false } : await post(k, token, body, signal);
      } finally {
        const next = waiting.shift();
        if (next) next(); else running--;
      }
    },
    /** Ends every push that is out or waiting, now. Later ones go as usual. */
    abort: (): void => {
      round.abort();
      round = new AbortController();
    },
  };
}
