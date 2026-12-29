import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApns, parseApnsKey, type ApnsKey } from "../src/apns.js";
import { phoneNotice } from "../src/notices.js";
import { createPhones, type PhonePush } from "../src/phones.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KEY: ApnsKey = { keyId: "KEY0000001", teamId: "TEAM000001", topic: "dev.example.bean", key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
const A = "a0000000-0000-4000-8000-000000000001";
const B = "b0000000-0000-4000-8000-000000000002";
const MAC = "C0000000-0000-4000-8000-000000000003";
const TOKEN = "ab".repeat(32);
const NEWS: PhonePush = { title: "digest", subtitle: "News", body: "## Today\n\nTwo **things** to read.", thread: "sprout digest", key: "run-1", open: { kind: "report", id: "run-1" } };

describe("Apple's push service", () => {
  let server: Http2Server | undefined;
  afterEach(() => { server?.close(); });

  it("gets a signed request, and a dead address is told apart from a refusal", async () => {
    const seen: { headers: Record<string, unknown>; body: string }[] = [];
    const answers: [number, string][] = [[200, ""], [410, '{"reason":"Unregistered"}'], [403, '{"reason":"InvalidProviderToken"}']];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += String(d); });
      req.on("end", () => { seen.push({ headers: { ...req.headers }, body }); const [status, text] = answers.shift()!; res.writeHead(status).end(text); });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const send = createApns(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const m = { token: TOKEN, payload: { aps: {} }, collapseId: "run-1" };
    expect(await send(KEY, m)).toBe("sent");
    expect(await send(KEY, m)).toBe("gone");
    await expect(send(KEY, m)).rejects.toThrow("403 InvalidProviderToken");

    expect(seen[0]).toMatchObject({ body: '{"aps":{}}', headers: { ":path": `/3/device/${TOKEN}`, "apns-topic": KEY.topic, "apns-push-type": "alert", "apns-collapse-id": "run-1" } });
    const [head, claims, sig] = String(seen[0]!.headers.authorization).replace("bearer ", "").split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toEqual({ alg: "ES256", kid: KEY.keyId });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ iss: KEY.teamId });
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
    expect(seen[1]!.headers.authorization).toBe(seen[0]!.headers.authorization); // Apple refuses a new one each time
  });

  it("rejects when nobody answers there", async () => {
    await expect(createApns("http://127.0.0.1:1")(KEY, { token: TOKEN, payload: {} })).rejects.toThrow();
  });

  it("needs a whole key", () => { expect(() => parseApnsKey('{"keyId":"x"}')).toThrow("apns.json needs"); });
});

function setup(o: { key?: string | null; allowed?: () => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bean-phones-"));
  const file = join(dir, "phones.json");
  const keyFile = join(dir, "apns.json");
  if (o.key !== null) writeFileSync(keyFile, o.key ?? JSON.stringify(KEY));
  const send = vi.fn(async (_k: ApnsKey, _m: { token: string; payload: object; collapseId?: string }): Promise<"sent" | "gone"> => "sent");
  const open = () => createPhones({ file, keyFile, send, ...(o.allowed ? { allowed: o.allowed } : {}) });
  return { file, send, open, phones: open() };
}

describe("phones", () => {
  it("are told in plain words, also after the core restarted", async () => {
    const { file, send, open, phones } = setup();
    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await open().tell(NEWS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toMatchObject({
      token: TOKEN,
      payload: { aps: { alert: { title: "digest", subtitle: "News", body: "Two things to read." }, "thread-id": "sprout digest" }, mac: MAC, open: NEWS.open },
    });
  });

  it("keep the payload under Apple's 4 KB whatever the text", async () => {
    const { send, phones } = setup();
    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    await phones.tell({ ...NEWS, title: "题".repeat(500), subtitle: "题".repeat(500), body: "长".repeat(9000) });
    expect(Buffer.byteLength(JSON.stringify(send.mock.calls[0]![1].payload))).toBeLessThan(4096);
  });

  it("hear nothing once they said so, are gone, or the owner turned phones off", async () => {
    let allowed = true;
    const { file, send, phones } = setup({ allowed: () => allowed });
    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    phones.said(A, null);
    await phones.tell(NEWS);
    expect(send).not.toHaveBeenCalled();

    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    allowed = false;
    await phones.tell(NEWS);
    expect(send).not.toHaveBeenCalled();

    allowed = true;
    send.mockResolvedValueOnce("gone");
    await phones.tell(NEWS);
    await phones.tell(NEWS);
    expect(send).toHaveBeenCalledTimes(1);

    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    phones.forget();
    expect(existsSync(file)).toBe(false);
    await phones.tell(NEWS);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("an app installed again takes its old self's place; one phone can be told alone", async () => {
    const { file, send, phones } = setup();
    phones.said(A, { token: TOKEN, mac: MAC, away: false });
    phones.said(B, { token: TOKEN, mac: MAC, away: false });
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual([B]);
    phones.said(A, { token: "cd".repeat(32), mac: MAC, away: false });
    await phones.tell(NEWS, B);
    expect(send.mock.calls.map((c) => c[1].token)).toEqual([TOKEN]);
  });

  it("malformed words store nothing; no key or a broken one never throws", async () => {
    const { file, phones } = setup();
    for (const v of [7, "x", {}, { token: "../../x", mac: MAC }, { token: TOKEN, mac: "x" }]) phones.said(A, v);
    expect(existsSync(file)).toBe(false);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const key of [null, "{"]) {
      const s = setup({ key });
      s.phones.said(A, { token: TOKEN, mac: MAC, away: true });
      expect(s.phones.isAway(A)).toBe(true);
      await s.phones.tell(NEWS);
      expect(s.send).not.toHaveBeenCalled();
    }
    err.mockRestore();
  });
});

describe("a chat's news for a phone", () => {
  const reply = (result: object) => ({ mountId: A, turnId: "t1", result });
  it("says what was answered, and that a card waits", () => {
    expect(phoneNotice("reply", reply({ reply: "**Done**, see the note." }), false)).toEqual({ key: "t1", body: "Done, see the note." });
    expect(phoneNotice("reply", reply({ reply: "", proposedNote: { title: "x" } }), false)).toEqual({ key: "t1", body: "Waiting for your OK", waits: "Waiting for your OK" });
    expect(phoneNotice("reply", { mountId: A, turnId: "t1", failed: "secret" }, false)?.body).toBe("Your message wasn't answered");
    expect(phoneNotice("live", { type: "turn", sessionId: "s", seq: 3, result: "All **green**" }, false)).toEqual({ key: "s:3", body: "All green" });
  });
  it("never an off-the-record chat's words, nor an agent's steps", () => {
    expect(phoneNotice("reply", reply({ reply: "secret" }), true)?.body).toBe("New reply");
    expect(phoneNotice("live", { type: "turn", sessionId: "s", seq: 3, result: "secret" }, true)?.body).toBe("The agent answered");
    for (const p of [{ type: "output", line: "x" }, { type: "text", text: "x" }, { type: "turn", interrupted: true, result: "" }]) expect(phoneNotice("live", p, false)).toBeUndefined();
    expect(phoneNotice("main", {}, false)).toBeUndefined();
  });
});
