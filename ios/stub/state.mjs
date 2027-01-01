// What the control server and the bridges share: one small file, replaced whole, so a bridge never reads half of it.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

/** Nothing wrong. `exit`: the attach command ends with this at once. `shellLimit`: the core is full. `app`: the handshake says it is
 * Bean's Mac app. `unknown`: chats end with a row and two cards (one pending, one settled) of kinds no app knows. `rich`: chats end with a row of most kinds there are. `delayMs`: the core's frames come this late.
 * `drop`: the connection breaks instead of bringing this op's answer. */
export const CALM = { exit: null, shellLimit: false, app: false, unknown: false, rich: false, delayMs: 0, drop: null };

const bool = (v) => typeof v === "boolean";
const CHECKS = {
  exit: (v) => v === null || v === 77 || v === 78 || v === 79, shellLimit: bool, app: bool, unknown: bool, rich: bool,
  delayMs: (v) => Number.isInteger(v) && v >= 0 && v <= 60_000, drop: (v) => v === null || (typeof v === "string" && /^[A-Za-z]+$/.test(v)),
};

/** `faults` over `state`; throws on one there isn't. */
export function withFaults(state, faults) {
  for (const [name, value] of Object.entries(faults)) {
    if (!Object.hasOwn(CHECKS, name) || !CHECKS[name](value)) throw new Error(`no such fault: ${name} = ${JSON.stringify(value)}`);
  }
  return { ...state, ...faults };
}

export const readState = (file) => JSON.parse(readFileSync(file, "utf8"));
export function writeState(file, state) {
  writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
