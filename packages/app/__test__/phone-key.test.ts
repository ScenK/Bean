import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isDeviceKey, MOVE_APP, pairingCommand } from "../src/phone-key.js";

const field = (b: Buffer | string): Buffer => {
  const body = Buffer.from(b);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
};
const key = (algo: string, ...parts: (Buffer | string)[]): string => `${algo} ${Buffer.concat([algo, ...parts].map(field)).toString("base64")}`;
const ED = "ssh-ed25519";
const EC = "ecdsa-sha2-nistp256";
const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
const ed = key(ED, Buffer.alloc(32, 7));
const ec = key(EC, "nistp256", point);

describe("isDeviceKey (#1976)", () => {
  it("takes a canonical Ed25519 or P-256 key", () => {
    expect(isDeviceKey(ed)).toBe(true);
    expect(isDeviceKey(ec)).toBe(true);
  });

  it("refuses anything else", () => {
    const offCurve = Buffer.from(point);
    offCurve[64]! ^= 1;
    const [, b64] = ed.split(" ");
    const loose = `${b64!.slice(0, -1)}${b64!.at(-1) === "=" ? "" : "="}`;
    for (const bad of [
      undefined, 7, "", `${ed} me@phone`, `${ed}\n`, ` ${ed}`, `${ed}\n${ed}`, ed.replace(" ", "  "), ed.replace(" ", "\t"), `restrict ${ed}`, `command="id" ${ed}`, `${ed}\0`,
      `${ED} ${loose}`, `${ED} not-base64!`, ed.replace(ED, EC), ec.replace(EC, ED), key("ssh-rsa", "x"),
      key(ED, Buffer.alloc(31)), key(ED, Buffer.alloc(33)), key(ED, Buffer.alloc(32), "more"), `${ED} ${Buffer.concat([field(ED), field(Buffer.alloc(32)), Buffer.from([0])]).toString("base64")}`,
      key(EC, "nistp384", point), key(EC, "nistp256", offCurve), key(EC, "nistp256", point.subarray(0, 64)),
      key(EC, "nistp256", Buffer.concat([Buffer.from([2]), point.subarray(1, 33)])), key(EC, "nistp256", Buffer.concat([Buffer.from([5]), point.subarray(1)])),
    ]) expect(isDeviceKey(bad), String(bad)).toBe(false);
  });
});

describe("pairingCommand (#1976)", () => {
  const deps = {
    exec: "/Applications/Bean.app/Contents/MacOS/Bean", attach: "/Applications/Bean.app/Contents/Resources/attach.cjs",
    switchFile: "/Users/me/Library/Application Support/Bean/phone-attach.json", packaged: true, inApplications: true, now: new Date(2026, 0, 5),
  };
  const ok = (r: ReturnType<typeof pairingCommand>) => { if ("error" in r) throw new Error(r.error); return r; };

  it("pins the key to the bridge, with a key id of its own each time", () => {
    const r = ok(pairingCommand(ed, "ios", deps));
    expect(r.keyId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.line).toBe(`restrict,command="/usr/bin/env ELECTRON_RUN_AS_NODE=1 '${deps.exec}' '${deps.attach}' --switch '${deps.switchFile}' --key-id '${r.keyId}' --device 'ios'" ${ed} bean-ios-2026-01-05`);
    expect(ok(pairingCommand(ed, "ios", deps)).keyId).not.toBe(r.keyId);
  });

  it("the Terminal command adds exactly that line, on a line of its own, whatever quotes a path has", () => {
    const home = mkdtempSync(join(tmpdir(), "bean-key-"));
    try {
      mkdirSync(join(home, ".ssh"));
      writeFileSync(join(home, ".ssh/authorized_keys"), "ssh-ed25519 OLD me"); // no newline at its end
      const attach = `/tmp/it's "my" \\"$HOME/attach.cjs`;
      const r = ok(pairingCommand(ec, "ipad", { ...deps, attach }));
      expect(spawnSync("/bin/sh", ["-c", r.command], { env: { HOME: home } }).status).toBe(0);
      expect(readFileSync(join(home, ".ssh/authorized_keys"), "utf8")).toBe(`ssh-ed25519 OLD me\n${r.line}\n`);
      // sshd's reading of the option: up to the first bare quote, `\"` = a quote.
      const option = /^restrict,command="((?:\\"|[^"])*)" ecdsa/.exec(r.line)![1]!.replaceAll('\\"', '"');
      const words = spawnSync("/bin/sh", ["-c", option.replace("/usr/bin/env", "printf '%s\\n'")], { encoding: "utf8" }).stdout.split("\n");
      expect(words[2]).toBe(attach);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("refuses an app that isn't in Applications, a bad key, device or path", () => {
    expect(pairingCommand(ed, "ios", { ...deps, inApplications: false })).toEqual({ error: MOVE_APP });
    ok(pairingCommand(ed, "ios", { ...deps, packaged: false, inApplications: false })); // a dev run
    expect(pairingCommand(`${ed} me`, "ios", deps)).toHaveProperty("error");
    expect(pairingCommand(ed, "tv' x" as never, deps)).toHaveProperty("error");
    expect(pairingCommand(ed, "ios", { ...deps, attach: "attach.cjs" })).toHaveProperty("error");
    expect(pairingCommand(ed, "ios", { ...deps, attach: "/a\nb" })).toHaveProperty("error");
  });
});
