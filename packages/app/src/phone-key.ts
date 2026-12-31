import { ECDH, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { shQuote } from "@bean/core";
import { pairedBridge } from "@bean/host/attach-stdio";
import type { DeviceKind } from "@bean/host";

// Pairing a device (#1976): its public SSH key becomes one `authorized_keys` line that can only run the Mac app's bridge
// (attach.cjs) as that device. Bean never edits ~/.ssh/authorized_keys: the person runs the command.

const BAD_KEY = "That isn't a public key Bean can use. Paste an ssh-ed25519 or ecdsa-sha2-nistp256 key: its type and the text after it, without a comment.";
export const MOVE_APP = "Move Bean to Applications, reopen it, then set up a device.";

/** The length-prefixed fields of an SSH key blob; undefined unless they fill it exactly. */
function sshFields(blob: Buffer): Buffer[] | undefined {
  const fields: Buffer[] = [];
  for (let at = 0; at < blob.length;) {
    if (blob.length - at < 4) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) return undefined;
    fields.push(blob.subarray(at + 4, end));
    at = end;
  }
  return fields;
}

function onP256(point: Buffer): boolean {
  if (point.length !== 65 || point[0] !== 4) return false;
  try { ECDH.convertKey(point, "prime256v1"); return true; } catch { return false; }
}

/** Exactly `<type> <base64>` of one Ed25519 or P-256 key, checked down to its bytes. */
export function isDeviceKey(text: unknown): text is string {
  if (typeof text !== "string" || text.length > 256) return false;
  const [, algo, b64] = /^(ssh-ed25519|ecdsa-sha2-nistp256) ([A-Za-z0-9+/]+={0,2})$/.exec(text) ?? [];
  if (!algo || !b64) return false;
  const blob = Buffer.from(b64, "base64");
  if (blob.toString("base64") !== b64) return false;
  const [name, ...rest] = sshFields(blob) ?? [];
  if (name?.toString("latin1") !== algo) return false;
  return algo === "ssh-ed25519"
    ? rest.length === 1 && rest[0]!.length === 32
    : rest.length === 2 && rest[0]!.toString("latin1") === "nistp256" && onP256(rest[1]!);
}

export interface PairingDeps {
  /** The app's own binary, the packaged bridge and the device-access switch file: absolute paths. */
  exec: string;
  attach: string;
  switchFile: string;
  /** `app.isPackaged` and `app.isInApplicationsFolder()`: a disk image or a translocated app is at a path that goes away. */
  packaged: boolean;
  inApplications: boolean;
  now?: Date;
}

/** The `authorized_keys` line for a device's key, with a key id of its own, and the Terminal command that adds it. */
export function pairingCommand(publicKey: unknown, device: DeviceKind, deps: PairingDeps): { keyId: string; line: string; command: string } | { error: string } {
  if (deps.packaged && !deps.inApplications) return { error: MOVE_APP };
  if (!isDeviceKey(publicKey)) return { error: BAD_KEY };
  const keyId = randomUUID();
  if (!pairedBridge(keyId, device, "desktop")) return { error: "Choose what kind of device this is." };
  for (const path of [deps.exec, deps.attach, deps.switchFile]) {
    if (!isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) return { error: "Bean is in a folder whose name can't be used here. Move it to Applications." };
  }
  const run = `/usr/bin/env ELECTRON_RUN_AS_NODE=1 ${shQuote(deps.exec)} ${shQuote(deps.attach)} --switch ${shQuote(deps.switchFile)} --key-id ${shQuote(keyId)} --device ${shQuote(device)}`;
  const now = deps.now ?? new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  // In an authorized_keys option only `\"` is an escape; any other backslash stands for itself.
  const line = `restrict,command="${run.replaceAll('"', '\\"')}" ${publicKey} bean-${device}-${day}`;
  // The leading newline: the file may not end in one. 077: sshd refuses a new ~/.ssh others can write to.
  return { keyId, line, command: `(umask 077; mkdir -p ~/.ssh && printf '\\n%s\\n' ${shQuote(line)} >> ~/.ssh/authorized_keys)` };
}
