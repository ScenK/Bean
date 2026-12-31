import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeFrame, frameReader } from "@bean/host";
import { runAttach } from "../src/attach-bridge.js";

const KEY = "5c000000-0000-4000-8000-000000000001";

describe("the paired device's SSH bridge (#1976)", () => {
  let dir: string;
  let file: string;
  let socket: string;
  let server: Server | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bean-attach-"));
    file = join(dir, "phone-attach.json");
    socket = join(dir, "core.sock");
  });
  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const turn = (enabled: unknown): void => writeFileSync(file, JSON.stringify({ enabled }), { mode: 0o600 });
  const run = async (asked: string | undefined = "bean-core attach", args = ["--switch", file, "--key-id", KEY, "--device", "ios"]) => {
    const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
    const code = await runAttach(args, { stdin, stdout, stderr, asked, socket });
    return { code, out: String(stdout.read() ?? ""), err: String(stderr.read() ?? "") };
  };
  /** The app's side: `on` gets the preface. */
  const listen = async (on: (sock: Socket, preface: unknown) => void): Promise<void> => {
    server = createServer((sock) => { sock.on("error", () => {}); sock.on("data", frameReader((m) => on(sock, m), () => {})); });
    await new Promise<void>((r) => server!.listen(socket, r));
    chmodSync(socket, 0o600);
  };
  const ack = (role = "desktop") => encodeFrame({ type: "bridgeAck", role })!;

  it("78 while the switch is missing or off, whatever is asked", async () => {
    for (const asked of ["bean-core attach", "bean-core --version", "id"]) expect((await run(asked)).code).toBe(78);
    turn(false);
    expect((await run("bean-core --version")).err).toBe("Device access is off on that Mac. Turn it on there in Settings → Other devices\n");
    turn("true");
    expect((await run()).code).toBe(78);
  });

  it("77 for a switch file it can't trust, or a malformed command line", async () => {
    writeFileSync(file, "{");
    expect((await run()).code).toBe(77);
    turn(true);
    chmodSync(file, 0o622);
    expect((await run()).code).toBe(77);
    chmodSync(file, 0o600);
    symlinkSync(file, join(dir, "link"));
    for (const args of [["--switch", join(dir, "link"), "--key-id", KEY, "--device", "ios"], ["--switch", dir, "--key-id", KEY, "--device", "ios"], ["--switch", file, "--key-id", "x", "--device", "ios"],
      ["--switch", file, "--key-id", KEY, "--device", "tv"], ["--switch", file, "--key-id", KEY, "--device", "ios", "--more"], []]) {
      expect((await run("bean-core --version", args)).code).toBe(77);
    }
  });

  it("answers --version, and runs nothing else", async () => {
    turn(true);
    expect(await run("/usr/local/bin/bean-core --version")).toEqual({ code: 0, out: expect.stringMatching(/^bean-core \S+ contract 11\n$/), err: "" });
    for (const asked of ["bean-core update", "sh -c id", "bean-core attach && id", ""]) expect(await run(asked)).toMatchObject({ code: 1, out: "" });
  });

  it("79 with nobody on the socket, a dead app's socket, or bean-core on it", async () => {
    turn(true);
    expect((await run()).code).toBe(79);
    await listen((sock) => sock.end(ack("headless")));
    expect((await run()).code).toBe(79);
    server!.close();
    const deadApp = `const [, socket] = process.argv; require("net").createServer().listen(socket, () => { require("fs").chmodSync(socket, 0o600); process.kill(process.pid, "SIGKILL"); })`;
    expect(spawnSync(process.execPath, ["-e", deadApp, socket]).signal).toBe("SIGKILL");
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    expect((await run()).code).toBe(79);
  });

  it("77 for a socket path it can't trust, or a malformed ack", async () => {
    turn(true);
    writeFileSync(socket, "", { mode: 0o600 });
    expect((await run()).code).toBe(77);
    rmSync(socket);
    await listen((sock) => sock.write(encodeFrame({ type: "hello" })!));
    expect((await run()).code).toBe(77);
    chmodSync(socket, 0o666);
    expect((await run()).code).toBe(77);
  });

  it("names its key to the app, then pipes; a hang-up is 79, or 78 once the switch went off", async () => {
    turn(true);
    const seen: unknown[] = [];
    let off = false;
    await listen((sock, m) => {
      seen.push(m);
      if (off) turn(false);
      sock.end(Buffer.concat([ack(), Buffer.from("piped")]));
    });
    expect(await run()).toMatchObject({ code: 79, out: "piped" });
    expect(seen).toEqual([{ type: "bridge", mode: "paired", keyId: KEY, device: "ios", expectedRole: "desktop" }]);
    off = true;
    expect(await run()).toMatchObject({ code: 78, out: "piped" });
  });
});
