import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { beanDir, contractText, coreSocketFile } from "@bean/core";
import { CONTRACT_RANGE } from "@bean/host";
import { attachStdio, BridgeError, pairedBridge, sshCommand } from "@bean/host/attach-stdio";

// What a paired device's SSH key runs on this Mac (#1976), as its forced command and nothing else. The exit code is what the
// device's Bean goes by (remote-core.ts `exitCopy`); stderr is for the Add a core check, which adds the full stop.

/** Device access is off. */
export const SWITCH_OFF = 78;
/** It is on, but this Mac's Bean isn't there to answer, or left. */
const AWAY = 79;
/** The switch or the socket isn't one to trust, or can't be read. */
const UNSAFE = 77;
/** Not something this key may run. */
const REFUSED = 1;

const SAID: Record<number, string> = {
  [SWITCH_OFF]: "Device access is off on that Mac. Turn it on there in Settings → Other devices",
  [AWAY]: "Bean isn't available on that Mac. Open it there, and check that it's using its own core",
  [UNSAFE]: "Bean on that Mac can't take connections right now. Check Settings → Other devices there",
  [REFUSED]: "This key only runs `bean-core attach` and `bean-core --version`",
};

const mine = (uid: number): boolean => uid === process.getuid?.();

/** The app's device-access switch, `{ enabled }`: 0 = on, else the exit code. */
export function switchCode(file: string): number {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? SWITCH_OFF : UNSAFE;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !mine(st.uid) || (st.mode & 0o022) !== 0 || st.size > 4096) return UNSAFE;
    const v = JSON.parse(readFileSync(fd, "utf8")) as { enabled?: unknown } | null;
    return v?.enabled === true ? 0 : SWITCH_OFF;
  } catch { return UNSAFE; } finally { closeSync(fd); }
}

function socketCode(path: string): number {
  try {
    const st = lstatSync(path);
    return st.isSocket() && mine(st.uid) && (st.mode & 0o077) === 0 ? 0 : UNSAFE;
  } catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT" ? AWAY : UNSAFE; }
}

export interface AttachIo { stdin: Readable; stdout: Writable; stderr: Writable; asked: string | undefined; socket: string }

/** Runs the bridge; the result is the exit code. */
export async function runAttach(args: string[], io: AttachIo = {
  stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, asked: process.env.SSH_ORIGINAL_COMMAND, socket: coreSocketFile(beanDir()),
}): Promise<number> {
  const print = (to: Writable, line: string): Promise<void> => new Promise((done) => { to.write(`${line}\n`, () => done()); });
  const code = await bridge(args, io, (line) => print(io.stdout, line));
  if (code !== 0) await print(io.stderr, SAID[code]!);
  return code;
}

async function bridge(args: string[], io: AttachIo, print: (line: string) => Promise<void>): Promise<number> {
  const one = { type: "string" } as const;
  let values: { switch?: string; "key-id"?: string; device?: string };
  try { ({ values } = parseArgs({ args, options: { switch: one, "key-id": one, device: one } })); } catch { return UNSAFE; }
  const preface = pairedBridge(values["key-id"], values.device, "desktop");
  const file = values.switch;
  if (!file || !preface) return UNSAFE;

  const off = switchCode(file);
  if (off) return off;
  const command = sshCommand(io.asked);
  if (!command) return REFUSED;
  if (command === "--version") {
    await print(`bean-core ${process.env.BEAN_CORE_VERSION ?? "dev"} contract ${contractText(CONTRACT_RANGE)}`);
    return 0;
  }
  const unsafe = socketCode(io.socket);
  if (unsafe === UNSAFE) return UNSAFE;
  if (!unsafe) {
    try { await attachStdio(io.socket, io.stdin, io.stdout, preface); } catch (err) {
      const gone = err instanceof BridgeError ? err.reason !== "ack" : ["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "");
      if (!gone) return UNSAFE;
    }
  }
  // Nobody there, or not any more. Turned off meanwhile? The app saves that before it hangs up.
  return switchCode(file) || AWAY;
}
