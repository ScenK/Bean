import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";

// Apple's push service: one HTTP/2 POST per notification, signed with the owner's own key (apns.json). The core
// talks to Apple directly; no server of Bean's stands between.

export interface ApnsKey {
  keyId: string;
  teamId: string;
  /** The app's bundle id. */
  topic: string;
  /** The .p8 file's text. */
  key: string;
}

/** Undefined = no push set up. A file that is there but wrong throws. */
export function parseApnsKey(text: string): ApnsKey {
  const v = JSON.parse(text) as Partial<Record<keyof ApnsKey, unknown>> | null;
  const { keyId, teamId, topic, key } = v ?? {};
  if ([keyId, teamId, topic, key].some((s) => typeof s !== "string" || !s)) throw new Error("apns.json needs keyId, teamId, topic and key");
  return { keyId, teamId, topic, key } as ApnsKey;
}

const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString("base64url");
export function apnsToken({ keyId, teamId, key }: ApnsKey, now: Date): string {
  const body = `${b64({ alg: "ES256", kid: keyId })}.${b64({ iss: teamId, iat: Math.floor(now.getTime() / 1000) })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key: createPrivateKey(key), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

// shortcut: the sandbox serves apps installed from Xcode only; TestFlight or the App Store needs api.push.apple.com, told apart per phone.
export const APNS_URL = "https://api.sandbox.push.apple.com";
const TIMEOUT_MS = 15_000;
/** Apple refuses a token over an hour old, and a new one more often than every 20 minutes. */
const TOKEN_MS = 45 * 60_000;
/** The device token is dead: the app was deleted, or the token was never this app's. */
const GONE = new Set(["Unregistered", "BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken"]);

export interface ApnsMessage { token: string; payload: object; /** A later one with the same id replaces it on the phone. */ collapseId?: string }

export function createApns(url = APNS_URL, now: () => Date = () => new Date()) {
  let jwt: { of: string; at: number; text: string } | undefined;
  const bearer = (k: ApnsKey): string => {
    const of = `${k.keyId} ${k.teamId} ${k.key}`;
    if (jwt?.of !== of || now().getTime() - jwt.at > TOKEN_MS) jwt = { of, at: now().getTime(), text: apnsToken(k, now()) };
    return jwt.text;
  };
  /** "gone" = forget this device token. Rejects when it wasn't sent. */
  return (k: ApnsKey, m: ApnsMessage): Promise<"sent" | "gone"> => new Promise((resolve, reject) => {
    const authorization = `bearer ${bearer(k)}`;
    const session = connect(url);
    const timer = setTimeout(() => fail(new Error("Apple's push service didn't answer")), TIMEOUT_MS);
    const fail = (err: Error): void => { clearTimeout(timer); session.destroy(); reject(err); };
    session.on("error", fail);
    const req = session.request({
      ":method": "POST", ":path": `/3/device/${m.token}`, authorization,
      "apns-topic": k.topic, "apns-push-type": "alert", "apns-priority": "10",
      ...(m.collapseId ? { "apns-collapse-id": m.collapseId.slice(0, 64) } : {}),
    });
    let status = 0;
    let body = "";
    req.on("response", (h) => { status = Number(h[":status"]); });
    req.setEncoding("utf8").on("data", (d: string) => { body += d; }).on("error", fail);
    req.on("end", () => {
      clearTimeout(timer);
      session.close();
      if (status === 200) return resolve("sent");
      let reason = "";
      try { reason = String((JSON.parse(body) as { reason?: unknown }).reason ?? ""); } catch { /* no reason given */ }
      if (GONE.has(reason)) return resolve("gone");
      if (reason === "ExpiredProviderToken") jwt = undefined;
      reject(new Error(`Apple's push service refused it: ${status} ${reason}`));
    });
    req.end(JSON.stringify(m.payload));
  });
}
