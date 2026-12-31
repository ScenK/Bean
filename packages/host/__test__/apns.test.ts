import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { constants, createSecureServer, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApns, MAX_PUSH_BYTES, readApnsKey } from "../src/apns.js";
import { fakeApple, says, writeKey } from "./apple.js";

const TOKEN = "ab".repeat(32);
let dir: string;
let file: string;
let apple: Awaited<ReturnType<typeof fakeApple>>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bean-apns-"));
  file = join(dir, "apns.json");
  apple = await fakeApple();
});
afterEach(() => { apple.close(); });

describe("apns.json", () => {
  test("none is no key; only a plain 0600 file of a sane size is read", () => {
    expect(readApnsKey(file)).toBeUndefined();
    writeKey(file);
    expect(readApnsKey(file)).toMatchObject({ teamId: "TEAM123456", keyId: "KEY1234567", topic: "com.example.bean" });
    for (const mode of [0o644, 0o640, 0o620, 0o700]) {
      chmodSync(file, mode);
      expect(() => readApnsKey(file), mode.toString(8)).toThrow(/chmod 600/);
    }
    chmodSync(file, 0o600);
    const link = join(dir, "link.json");
    symlinkSync(file, link);
    expect(() => readApnsKey(link)).toThrow(/link/);
    mkdirSync(join(dir, "folder"), { mode: 0o700 });
    expect(() => readApnsKey(join(dir, "folder"))).toThrow(/plain file/);
    writeFileSync(file, "x".repeat(20_000));
    expect(() => readApnsKey(file)).toThrow(/too big/);
  });

  test("says what is wrong with it, never a word of it", () => {
    const why = (text: string): string => {
      writeFileSync(file, text, { mode: 0o600 });
      try { readApnsKey(file); } catch (err) { return (err as Error).message; }
      return "fine";
    };
    expect(why("SECRET")).toBe("it isn't valid JSON");
    for (const text of ["null", "[]", "{}", '"SECRET"', '{"teamId":1}']) expect(why(text)).toBe("it needs teamId, keyId, topic and key");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    for (const [more, says] of [[{ key: "SECRET" }, /\.p8/], [{ key: rsa }, /\.p8/], [{ teamId: "short" }, /10 letters/], [{ topic: "a\r\nb" }, /bundle id/]] as const) {
      writeKey(file, more);
      expect(why(readFileSync(file, "utf8"))).toMatch(says);
    }
  });
});

describe("sending", () => {
  const part = (jwt: string, i: number) => JSON.parse(Buffer.from(jwt.split(".")[i]!, "base64url").toString()) as Record<string, unknown>;
  const jwtOf = (i: number): string => String(apple.got[i]!.headers.authorization).replace(/^bearer /, "");

  test("one POST, signed ES256 with the raw signature; the token is kept 50 minutes and made anew for another key", async () => {
    let now = 1_800_000_000_000;
    const apns = createApns({ origin: apple.origin, now: () => now });
    const pub = writeKey(file);
    const key = readApnsKey(file)!;
    expect(await apns.send(key, TOKEN, { aps: { alert: "hé" } })).toEqual({ ok: true });
    expect(apple.got[0]).toMatchObject({ path: `/3/device/${TOKEN}`, body: '{"aps":{"alert":"hé"}}', headers: { ":method": "POST", "apns-topic": "com.example.bean", "apns-push-type": "alert" } });
    const jwt = jwtOf(0);
    expect([part(jwt, 0), part(jwt, 1)]).toEqual([{ alg: "ES256", kid: "KEY1234567" }, { iss: "TEAM123456", iat: 1_800_000_000 }]);
    const signature = Buffer.from(jwt.split(".")[2]!, "base64url");
    expect(signature).toHaveLength(64);
    expect(verify("sha256", Buffer.from(jwt.slice(0, jwt.lastIndexOf("."))), { key: pub, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);

    now += 50 * 60_000 - 1;
    await apns.send(readApnsKey(file)!, TOKEN, {}); // read again, still the same key
    expect(jwtOf(1)).toBe(jwt);
    now += 1;
    await apns.send(key, TOKEN, {});
    expect(part(jwtOf(2), 1).iat).toBe(1_800_003_000);
    const next = writeKey(file);
    await apns.send(readApnsKey(file)!, TOKEN, {});
    const fresh = jwtOf(3);
    expect(verify("sha256", Buffer.from(fresh.slice(0, fresh.lastIndexOf("."))), { key: next, dsaEncoding: "ieee-p1363" }, Buffer.from(fresh.split(".")[2]!, "base64url"))).toBe(true);
  });

  test("each way Apple refuses has its own words, and it is asked once", async () => {
    const apns = createApns({ origin: apple.origin });
    writeKey(file);
    const key = readApnsKey(file)!;
    for (const [status, body, want] of [
      [403, { reason: "InvalidProviderToken" }, { ok: false, reason: "Apple didn't accept the key" }],
      [410, { reason: "Unregistered", timestamp: 1234 }, { ok: false, reason: "That phone no longer accepts notifications", gone: { since: 1234 } }],
      [410, { reason: "ExpiredToken" }, { ok: false, reason: "That phone no longer accepts notifications", gone: {} }],
      [410, undefined, { ok: false, reason: "Apple returned 410" }],
      [400, { reason: "BadDeviceToken", timestamp: "x" }, { ok: false, reason: "That phone no longer accepts notifications", gone: {} }],
      [400, { reason: "BadTopic" }, { ok: false, reason: "Apple returned 400" }],
      [301, undefined, { ok: false, reason: "Apple returned 301" }],
      [503, { reason: "Shutdown" }, { ok: false, reason: "Apple returned 503" }],
    ] as const) {
      const before = apple.got.length;
      apple.answer = says(status, body);
      expect(await apns.send(key, TOKEN, {}), String(status)).toEqual(want);
      expect(apple.got.length - before).toBe(1);
    }
  });

  test("an answer cut short never says a phone is gone", async () => {
    const apns = createApns({ origin: apple.origin, timeoutMs: 300 });
    writeKey(file);
    const key = readApnsKey(file)!;
    const cuts: [string, (s: ServerHttp2Stream) => void][] = [
      ["deadline", () => {}],
      ["stream reset", (s) => { setTimeout(() => s.close(constants.NGHTTP2_INTERNAL_ERROR), 20); }],
      ["connection lost", (s) => { setTimeout(() => s.session?.destroy(), 20); }],
      ["too big", (s) => { s.write("y".repeat(9_000)); }],
    ];
    for (const [how, cut] of cuts) {
      apple.answer = (s) => { s.respond({ ":status": 410 }); s.write('{"reason":"Unregistered","timest'); cut(s); };
      expect(await apns.send(key, TOKEN, {}), how).toEqual({ ok: false, reason: "Apple returned 410" });
    }
  });

  test("bounded: 4096 bytes out, 8 KiB back, a deadline, ten at once", async () => {
    const apns = createApns({ origin: apple.origin, timeoutMs: 300 });
    writeKey(file);
    const key = readApnsKey(file)!;
    const fill = (n: number) => ({ a: "é".repeat(4) + "x".repeat(n - 8 - '{"a":""}'.length) });
    expect(await apns.send(key, TOKEN, fill(MAX_PUSH_BYTES))).toEqual({ ok: true });
    await expect(apns.send(key, TOKEN, fill(MAX_PUSH_BYTES + 1))).rejects.toThrow(/4096/);
    expect(apple.got).toHaveLength(1);

    apple.answer = (s) => { s.respond({ ":status": 400 }); s.write(`{"reason":"BadDeviceToken","x":"${"y".repeat(9_000)}`); };
    const from = performance.now();
    expect(await apns.send(key, TOKEN, {})).toEqual({ ok: false, reason: "Apple returned 400" });
    expect(performance.now() - from).toBeLessThan(250); // hung up on, not waited for

    apple.answer = () => {}; // never answers
    const hasPlace = vi.fn(() => true); // counted here: the server may hear of a new push before the end of the one it replaces
    const out = Array.from({ length: 12 }, () => apns.send(key, TOKEN, {}, hasPlace));
    expect(hasPlace).toHaveBeenCalledTimes(10);
    const results = await Promise.all(out);
    expect(hasPlace).toHaveBeenCalledTimes(12);
    expect(results).toEqual(results.map(() => ({ ok: false, reason: "Couldn't reach Apple" })));
    apple.close();
    expect(await apns.send(key, TOKEN, {})).toEqual({ ok: false, reason: "Couldn't reach Apple" });
  });

  test("abort ends what is out and what waits, and later pushes go", async () => {
    const apns = createApns({ origin: apple.origin });
    writeKey(file);
    const key = readApnsKey(file)!;
    const answer = apple.answer;
    const closed = vi.fn();
    apple.answer = (s) => { s.on("close", closed); };
    const out = Array.from({ length: 12 }, () => apns.send(key, TOKEN, {}));
    await vi.waitFor(() => expect(apple.got).toHaveLength(10));
    apns.abort();
    expect(await Promise.all(out)).toEqual(out.map(() => ({ ok: false })));
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(10));
    expect(apple.got).toHaveLength(10);
    apple.answer = answer;
    expect(await apns.send(key, TOKEN, {})).toEqual({ ok: true });
  });

  test("a server that can't prove who it is gets nothing", async () => {
    const [k, c] = [join(dir, "k.pem"), join(dir, "c.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
    const stream = vi.fn();
    const server = createSecureServer({ key: readFileSync(k), cert: readFileSync(c) });
    server.on("stream", stream);
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    writeKey(file);
    const apns = createApns({ origin: `https://localhost:${(server.address() as AddressInfo).port}` });
    expect(await apns.send(readApnsKey(file)!, TOKEN, {})).toEqual({ ok: false, reason: "Couldn't reach Apple" });
    expect(stream).not.toHaveBeenCalled();
    server.close();
  });
});
