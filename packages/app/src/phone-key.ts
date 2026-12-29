/** "Allow my phone to connect": the phone's public key and its authorized_keys line. Node- and
 * Electron-free, shared by main (the options) and Settings (the key, the copied line). */

/** Each accepted key type → its whole decoded length. */
const KEY_BYTES: Record<string, number> = { "ssh-ed25519": 51, "ecdsa-sha2-nistp256": 104 };

/** The pasted key, or undefined unless it is exactly one `<type> <base64>`. An option, a comment or a
 * second line would land in authorized_keys and could widen what the key may do. */
export function phoneKey(text: string): string | undefined {
  const key = text.trim();
  const [, type, b64] = /^(ssh-ed25519|ecdsa-sha2-nistp256) ([A-Za-z0-9+/]+=?)$/.exec(key) ?? [];
  if (!type || !b64) return undefined;
  let blob: string;
  try { blob = atob(b64); } catch { return undefined; }
  // The blob names its own type; a cut-off or mismatched one would only fail later, silently, in sshd.
  const whole = blob.length === KEY_BYTES[type] && blob.startsWith(`\0\0\0${String.fromCharCode(type.length)}${type}`) && btoa(blob) === b64;
  return whole ? key : undefined;
}

const shQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** The options before the key: it may run `script` under `exec` and nothing else. `env` because the
 * login shell may be one without `VAR=x command`; sshd unescapes only `\"`. */
export const phoneKeyOptions = (exec: string, script: string): string =>
  `restrict,command="${`/usr/bin/env ELECTRON_RUN_AS_NODE=1 ${shQuote(exec)} ${shQuote(script)}`.replaceAll('"', '\\"')}"`;
