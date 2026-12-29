import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { createApns, parseApnsKey, type ApnsKey } from "./apns.js";
import { preview } from "./preview.js";

// The phones that asked to be told things (iOS push). A phone says who it is with its heartbeat; the core keeps
// that in phones.json, since the time to push is when no phone is attached.

interface Phone {
  /** Apple's address of the app on that phone. */
  token: string;
  /** What the phone calls this Bean: handed back in each push, so a tap opens the right one. */
  mac: string;
}

export interface PhonePush {
  title: string;
  subtitle?: string;
  /** Markdown; the phone gets its first words. */
  body: string;
  /** Notifications of one thread stack together. */
  thread: string;
  /** The same thing told twice shows once. */
  key: string;
  open: { kind: "home" } | { kind: "chat" | "report"; id: string };
}

const TOKEN = /^[0-9a-f]{64,200}$/i;
const ID = /^[0-9a-f-]{36}$/i;
const MAX_PHONES = 10;

export function createPhones(deps: {
  file: string;
  keyFile: string;
  /** The owner lets phones in at all; absent = yes. */
  allowed?: () => boolean;
  send?: (key: ApnsKey, m: { token: string; payload: object; collapseId?: string }) => Promise<"sent" | "gone">;
}) {
  const send = deps.send ?? createApns();
  const read = (): Record<string, Phone> => {
    try { return JSON.parse(readFileSync(deps.file, "utf8")) as Record<string, Phone>; } catch { return {}; }
  };
  let phones = read();
  const save = (next: Record<string, Phone>): void => {
    phones = next;
    mkdirSync(dirname(deps.file), { recursive: true });
    writeFileSync(`${deps.file}.tmp`, JSON.stringify(phones), { mode: 0o600 });
    renameSync(`${deps.file}.tmp`, deps.file);
  };
  const drop = (gone: (id: string, p: Phone) => boolean): void => {
    const kept = Object.entries(phones).filter(([id, p]) => !gone(id, p));
    if (kept.length !== Object.keys(phones).length) save(Object.fromEntries(kept));
  };
  /** Attached, yet nobody is looking at the app. */
  const away = new Set<string>();

  const key = (): ApnsKey | undefined => {
    let text: string;
    try { text = readFileSync(deps.keyFile, "utf8"); } catch { return undefined; }
    return parseApnsKey(text);
  };

  return {
    /** A shell's word about itself, from its heartbeat: null = stop telling it things; anything malformed is ignored. */
    said: (shellId: string, v: unknown): void => {
      if (v === null) { away.delete(shellId); drop((id) => id === shellId); return; }
      const { token, mac, away: now } = (typeof v === "object" ? v : {}) as Record<string, unknown>;
      if (now === true) away.add(shellId); else away.delete(shellId);
      if (typeof token !== "string" || !TOKEN.test(token) || typeof mac !== "string" || !ID.test(mac)) return;
      const was = phones[shellId];
      if (was?.token === token && was.mac === mac) return;
      // An app installed again is a new shell on the same address.
      const others = Object.entries(phones).filter(([id, p]) => id !== shellId && p.token !== token);
      save(Object.fromEntries([...others, [shellId, { token, mac }] as const].slice(-MAX_PHONES)));
    },
    isAway: (shellId: string): boolean => away.has(shellId),
    /** Every phone has to ask again. */
    forget: (): void => { phones = {}; away.clear(); rmSync(deps.file, { force: true }); },
    /** Tells every phone, or just one. Never throws: a push is a courtesy, not part of the work. */
    tell: async (n: PhonePush, only?: string): Promise<void> => {
      const to = Object.entries(phones).filter(([id]) => only === undefined || id === only);
      if (to.length === 0 || deps.allowed?.() === false) return;
      try {
        const k = key();
        if (!k) return;
        await Promise.all(to.map(async ([, { token, mac }]) => {
          const payload = {
            aps: {
              alert: { title: n.title.slice(0, 100), ...(n.subtitle ? { subtitle: n.subtitle.slice(0, 100) } : {}), body: preview(n.body) || "…" },
              sound: "default", "thread-id": n.thread,
            },
            mac, open: n.open,
          };
          // Hashed: a key may be long, or say something.
          const collapseId = createHash("sha256").update(n.key).digest("hex").slice(0, 32);
          if (await send(k, { token, payload, collapseId }) === "gone") drop((_id, p) => p.token === token);
        }));
      } catch (err) {
        console.error("bean: telling the phone failed:", err instanceof Error ? err.message : err);
      }
    },
  };
}

export type Phones = ReturnType<typeof createPhones>;
