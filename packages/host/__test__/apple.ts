import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";

/** A push service to test against, over plain HTTP/2. `answer` decides each push; by default Apple takes it. */
export async function fakeApple() {
  const got: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const apple = {
    got,
    answer: ((s) => { s.respond({ ":status": 200 }); s.end(); }) as (s: ServerHttp2Stream, token: string) => void,
    origin: "",
    close: () => { for (const s of sessions) s.destroy(); server.close(); },
  };
  const sessions = new Set<{ destroy: () => void }>();
  const server: Http2Server = createServer();
  server.on("session", (s) => { sessions.add(s); s.on("close", () => sessions.delete(s)); s.on("error", () => {}); });
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.on("error", () => {});
    stream.on("data", (d: Buffer) => { body += d.toString(); });
    stream.on("end", () => {
      const path = String(headers[":path"]);
      got.push({ path, headers, body });
      apple.answer(stream, path.split("/").at(-1)!);
    });
  });
  await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
  apple.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return apple;
}
export const says = (status: number, body?: object) => (s: ServerHttp2Stream): void => {
  s.respond({ ":status": status });
  s.end(body && JSON.stringify(body));
};

/** Writes an `apns.json`, and returns what checks its signatures. */
export function writeKey(file: string, more: object = {}): KeyObject {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(file, JSON.stringify({ teamId: "TEAM123456", keyId: "KEY1234567", topic: "com.example.bean", key, ...more }), { mode: 0o600 });
  return publicKey;
}
