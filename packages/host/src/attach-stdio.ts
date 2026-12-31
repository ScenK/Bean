import { connect } from "node:net";
import type { Readable, Writable } from "node:stream";
import { bridgeAckGuard, bridgeGuard, type Bridge, type BridgeAck, type BridgeRole } from "./contract.js";
import { encodeFrame } from "./remote.js";

// The bridge a shell comes in through over SSH: `bean-core attach`, and the Mac app's `attach.cjs` (#1976). It says who the
// connection is on the very socket it then pipes, so nothing its client sends can claim another device's key.

/** A login with a shell of its own: it names no key. */
const LEGACY: Bridge = { type: "bridge", mode: "legacy", expectedRole: "headless" };
const ACK_TIMEOUT_MS = 10_000;
/** An ack is some 40 bytes. */
const MAX_ACK_BYTES = 1024;

/** `role` = the other kind of Bean serves the socket; `ack` = no valid answer to the preface; `closed` = the core hung up. */
export class BridgeError extends Error {
  constructor(readonly reason: "role" | "ack" | "closed", message: string) { super(message); }
}

/** The preface of a key's forced command; undefined when its arguments are malformed. */
export function pairedBridge(keyId: unknown, device: unknown, expectedRole: BridgeRole): Bridge | undefined {
  const bridge = { type: "bridge", mode: "paired", keyId, device, expectedRole };
  return bridgeGuard(bridge) ? bridge as Bridge : undefined;
}

/** What a forced command's client asked for (`SSH_ORIGINAL_COMMAND`), matched whole; undefined = anything else. */
export const sshCommand = (asked: string | undefined): "attach" | "--version" | undefined =>
  /^(?:\/usr\/local\/bin\/)?bean-core (attach|--version)$/.exec(asked ?? "")?.[1] as "attach" | "--version" | undefined;

/** Sends the preface, waits for the core's ack, then pipes stdio to the socket, byte for byte (the core enforces the
 * frames). Resolves when the core has closed the connection and everything it sent is written to `output`. */
export function attachStdio(path: string, input: Readable, output: Writable, preface: Bridge = LEGACY): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    let acked = false;
    let head = Buffer.alloc(0);
    const fail = (err: Error): void => {
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new BridgeError("ack", "the core didn't answer")), ACK_TIMEOUT_MS);
    const onAck = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      if (head.length < 4) return;
      const end = 4 + head.readUInt32BE(0);
      if (end > MAX_ACK_BYTES) return fail(new BridgeError("ack", "the core sent a malformed answer"));
      if (head.length < end) return;
      sock.off("data", onAck);
      sock.pause();
      let ack: unknown;
      try { ack = JSON.parse(head.subarray(4, end).toString("utf8")); } catch { /* refused below */ }
      if (!bridgeAckGuard(ack)) return fail(new BridgeError("ack", "the core sent a malformed answer"));
      const { role } = ack as BridgeAck;
      if (role !== preface.expectedRole) {
        return fail(new BridgeError("role", role === "desktop" ? "the Bean app is running here, not bean-core" : "bean-core is running here, not the Bean app"));
      }
      clearTimeout(timer);
      acked = true;
      if (head.length > end) sock.unshift(head.subarray(end));
      input.pipe(sock);
      sock.pipe(output, { end: false });
    };
    sock.on("error", (err) => fail(acked ? new BridgeError("closed", err.message) : err));
    sock.once("connect", () => { sock.write(encodeFrame(preface)!); });
    sock.on("data", onAck);
    // Resolve once the output has flushed: exiting on the socket's close alone truncates a slow stdout.
    sock.once("close", () => {
      if (acked) output.end(() => resolve());
      else fail(new BridgeError("closed", "the core closed the connection"));
    });
  });
}
