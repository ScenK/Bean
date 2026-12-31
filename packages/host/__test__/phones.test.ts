import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createPhonePush, createPhones, MAX_PHONES, pairedPhone, type Phone } from "../src/phones.js";
import { fakeApple, says, writeKey } from "./apple.js";

const token = (n: number): string => n.toString(16).padStart(64, "0");
const MAC = "b0000000-0000-4000-8000-000000000001";
const phone = (n: number, ownerRole: Phone["ownerRole"] = "desktop") => ({ shellId: `key:${n}`, ownerRole, token: token(n), mac: MAC, device: "ios" as const });
let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-phones-")); file = join(dir, "phones.json"); });
const saved = (): Phone[] => (JSON.parse(readFileSync(file, "utf8")) as { phones: Phone[] }).phones;

describe("phones.json", () => {
  test("0600, whole, nothing left beside it; the same phone again replaces its own", () => {
    let now = 5;
    const phones = createPhones(file, () => now);
    phones.register(phone(1));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["phones.json"]);
    const [first] = saved();
    expect(first).toEqual({ ...phone(1), registeredAt: 5, version: expect.any(String) });
    now = 6;
    phones.register({ ...phone(1), token: token(9) });
    expect(saved()).toEqual([{ ...phone(1), token: token(9), registeredAt: 6, version: expect.any(String) }]);
    expect(saved()[0]!.version).not.toBe(first!.version);
    phones.unregister("desktop", "key:1");
    phones.unregister("desktop", "key:1");
    expect(existsSync(file)).toBe(false);
  });

  test("a link, or a file others may read, is neither read nor replaced", () => {
    const phones = createPhones(file);
    const other = join(dir, "other.json");
    writeFileSync(other, "{}", { mode: 0o600 });
    symlinkSync(other, file);
    for (const go of [() => phones.list("desktop"), () => phones.register(phone(1)), () => phones.unregister("desktop", "key:1")]) expect(go).toThrow(/phones\.json: it's a link/);
    expect(readFileSync(other, "utf8")).toBe("{}");
    const open = createPhones(other);
    chmodSync(other, 0o644);
    expect(() => open.register(phone(1))).toThrow(/chmod 600/);
  });

  test("what can't be made out has no phones, and doesn't stop them registering again", () => {
    for (const text of ["{", "null", "[]", '{"key:1":{"token":"x"}}', '{"phones":[{"shellId":"key:1"},null]}']) {
      writeFileSync(file, text, { mode: 0o600 });
      const phones = createPhones(file);
      expect(phones.list("desktop"), text).toEqual([]);
      phones.register(phone(1));
      expect(saved(), text).toHaveLength(1);
    }
  });

  test("ten phones; one token belongs to one of them", () => {
    const phones = createPhones(file);
    for (let i = 0; i < MAX_PHONES; i++) phones.register(phone(i));
    expect(() => phones.register(phone(99))).toThrow(/10 phones/);
    phones.register(phone(3)); // not one more
    expect(() => phones.register({ ...phone(3), token: token(4) })).toThrow(/already registered/);
    expect(saved()).toHaveLength(MAX_PHONES);
    expect(phones.list("desktop").find((p) => p.shellId === "key:3")!.token).toBe(token(3));
  });

  test("a token taken with one kind of Bean is refused to another device key with the other, either way", () => {
    for (const [first, second] of [["desktop", "headless"], ["headless", "desktop"]] as const) {
      const phones = createPhones(file);
      phones.register(phone(1, first));
      expect(() => phones.register({ ...phone(2, second), token: token(1) })).toThrow(/already registered/);
      expect(saved()).toEqual([expect.objectContaining(phone(1, first))]);
      phones.register(phone(1, second)); // the same key may have both
      expect(saved()).toHaveLength(2);
      phones.unregister(first, "key:1");
      phones.unregister(second, "key:1");
    }
  });

  test("the Mac app's phones are wiped, bean-core's stay", () => {
    const phones = createPhones(file);
    phones.wipeDesktop();
    expect(existsSync(file)).toBe(false);
    phones.register(phone(1));
    phones.register(phone(1, "headless"));
    phones.register(phone(2));
    phones.wipeDesktop();
    expect(saved()).toEqual([expect.objectContaining(phone(1, "headless"))]);
    expect([phones.list("desktop"), phones.list("headless").length]).toEqual([[], 1]);
  });

  test("a wipe that can't be written throws, and those phones are gone all the same", () => {
    const phones = createPhones(file);
    phones.register(phone(1));
    phones.register(phone(2, "headless"));
    chmodSync(dir, 0o500);
    try { expect(() => phones.wipeDesktop()).toThrow(); } finally { chmodSync(dir, 0o700); }
    expect(saved()).toHaveLength(2);
    expect(phones.list("desktop")).toEqual([]);
    phones.register(phone(3));
    expect(saved().map((p) => p.shellId)).toEqual(["key:2", "key:3"]);
    expect(phones.list("desktop")).toHaveLength(1);
  });

  test("only the registration Apple was asked about is dropped, and not if it is newer than what Apple says", () => {
    let now = 100;
    const phones = createPhones(file, () => now);
    phones.register(phone(1));
    const [old] = saved();
    phones.drop(old!.version, 99);
    expect(saved()).toHaveLength(1);
    now = 200;
    phones.register(phone(1));
    phones.drop(old!.version);
    expect(saved()).toHaveLength(1);
    phones.drop(saved()[0]!.version, 200);
    expect(existsSync(file)).toBe(false);
  });
});

test("only a paired iPhone or iPad is a phone", () => {
  expect(pairedPhone("key:1", "ipad")).toEqual({ shellId: "key:1", device: "ipad" });
  for (const [install, device] of [["key:1", "mac"], ["key:1", undefined], [MAC, "ios"], ["local", "mac"], ["", "ios"]] as const) expect(pairedPhone(install, device)).toBeUndefined();
});

describe("pushes", () => {
  let apple: Awaited<ReturnType<typeof fakeApple>>;
  let on: boolean;
  let now: number;
  beforeEach(async () => { apple = await fakeApple(); on = true; now = 1_800_000_000_000; });
  afterEach(() => { apple.close(); vi.restoreAllMocks(); });
  const make = (role: Phone["ownerRole"] = "desktop") => createPhonePush({ dir, role, allowed: () => on, apns: { origin: apple.origin, now: () => now } });
  const who = (n: number) => ({ shellId: `key:${n}`, device: "ios" as const });
  const req = (n: number) => ({ token: token(n), mac: MAC });

  test("a phone registers before there is a key; the key is read as it is now", async () => {
    const push = make();
    expect(push.status()).toEqual({ key: "missing", phoneCount: 0 });
    expect(await push.test()).toEqual({ sent: 0, total: 0, error: "No Apple key" });
    expect(push.register(who(1), req(1))).toEqual({ ok: true });
    expect(push.status()).toEqual({ key: "missing", phoneCount: 1 });
    const key = join(dir, "apns.json");
    writeFileSync(key, "{", { mode: 0o600 });
    expect(push.status()).toEqual({ key: { error: "it isn't valid JSON" }, phoneCount: 1 });
    expect(await push.test()).toEqual({ sent: 0, total: 1, error: "Can't use ~/.bean/apns.json: it isn't valid JSON" });
    writeKey(key);
    expect(push.status()).toEqual({ key: "ready", phoneCount: 1 });
    expect(await push.test()).toEqual({ sent: 1, total: 1 });
    expect(JSON.parse(apple.got[0]!.body)).toEqual({
      aps: { alert: { title: "Bean", body: expect.stringMatching(/^Test notification from .+\.$/) }, sound: "default" }, mac: MAC, open: { kind: "home" },
    });
    expect(JSON.stringify(push.status())).not.toContain(token(1));
  });

  test("a failure is kept until the next push Apple takes; a dead phone is dropped", async () => {
    writeKey(join(dir, "apns.json"));
    const push = make();
    push.register(who(1), req(1));
    push.register(who(2), req(2));
    apple.answer = (s, t) => says(t === token(1) ? 410 : 200, t === token(1) ? { reason: "Unregistered", timestamp: now } : undefined)(s);
    expect(await push.test()).toEqual({ sent: 1, total: 2, error: "That phone no longer accepts notifications" });
    expect(push.status()).toEqual({ key: "ready", phoneCount: 1, lastFailure: { reason: "That phone no longer accepts notifications", at: now } });
    expect(await push.test()).toEqual({ sent: 1, total: 1 });
    expect(push.status()).toEqual({ key: "ready", phoneCount: 1 });
    apple.answer = says(403, { reason: "InvalidProviderToken" });
    const [a, b] = [push.test(), push.test()]; // a double click
    expect([await a, await b]).toEqual([{ sent: 0, total: 1, error: "Apple didn't accept the key" }, { sent: 0, total: 1, error: "Apple didn't accept the key" }]);
    expect(apple.got).toHaveLength(4);
  });

  test("each kind of Bean tells its own phones only", async () => {
    writeKey(join(dir, "apns.json"));
    make("headless").register(who(1), req(1));
    const push = make();
    expect(push.status().phoneCount).toBe(0);
    expect(await push.test()).toEqual({ sent: 0, total: 0, error: "No phones registered" });
    push.register(who(1), req(1)); // the same phone with both
    expect(await push.test()).toEqual({ sent: 1, total: 1 });
  });

  test("a phone that registered again while Apple was answering stays", async () => {
    writeKey(join(dir, "apns.json"));
    const push = make();
    push.register(who(1), req(1));
    apple.answer = (s) => { push.register(who(1), req(1)); says(410, { reason: "Unregistered" })(s); };
    await push.test();
    expect(push.status().phoneCount).toBe(1);
  });

  test("turned off: what is out ends and says nothing of itself, the phones go, and none comes back", async () => {
    writeKey(join(dir, "apns.json"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const push = make();
    push.register(who(1), req(1));
    apple.answer = () => {}; // never answers
    const out = push.test();
    await vi.waitFor(() => expect(apple.got).toHaveLength(1));
    on = false;
    push.stop({ wipe: true });
    expect(existsSync(file)).toBe(false);
    expect(await out).toMatchObject({ sent: 0, total: 1, error: expect.stringMatching(/isn't serving/) });
    expect(() => push.register(who(1), req(1))).toThrow(/isn't serving/);
    expect(() => push.unregister("key:1")).toThrow(/isn't serving/);
    expect(await push.test()).toMatchObject({ sent: 0, total: 0, error: expect.stringMatching(/isn't serving/) });
    expect(push.status()).toEqual({ key: "ready", phoneCount: 0 });
    expect(existsSync(file)).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  test("quitting keeps the phones", () => {
    const push = make();
    push.register(who(1), req(1));
    push.stop({ wipe: false });
    expect(push.status().phoneCount).toBe(1);
  });
});
