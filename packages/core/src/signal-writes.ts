// What a sprout run reports to the shared signals: the BEAN_BOARD_OUT file a command writes, the
// trailing `SIGNAL:` lines a model step ends with, and the check of both against `Routine.writes`.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { failedReason } from "./agent-rules.js";
import { boardOutDir } from "./config.js";
import { SIGNAL_KEY_RE, type SignalWriteDecl } from "./coordination-types.js";

export const BOARD_OUT_MAX_BYTES = 16 * 1024;
export const BOARD_OUT_MAX_RECORDS = 32;
export const BOARD_OUT_MAX_RECORD_BYTES = 1_024;
export const SIGNAL_NOTE_MAX = 200;

/** One write as reported, not yet checked against what the sprout declares. */
export type SignalWrite = { op: "set"; key: string; value: string; note?: string } | { op: "clear"; key: string };
/** What a command's `BEAN_BOARD_OUT` file held: its writes, or why it couldn't be read. The reason is
 * always Bean's own fixed wording, never the report's text or a path. */
export type BoardReport = readonly SignalWrite[] | { unreadable: string };
/** A write the sprout declares, with its declaration's lifetime (null = until cleared). */
export type SignalMutation = SignalWrite & { ttlMinutes: number | null };
/** A refused write, for `signal_rejections`. `sourceKind`: the step's kind, or "watch". An empty `key` =
 * a report that couldn't be read, with the reason in `value`. */
export interface RejectedWrite { stepId?: string; op: "set" | "clear"; key: string; value?: string; sourceKind: string }
/** What a finished run (or poll) wants committed. */
export interface RunSignals { signals: SignalMutation[]; rejected: RejectedWrite[] }

const LINE = "SIGNAL:";

/** The JSONL a command wrote. Throws on anything malformed or over a limit: a batch is all or nothing. */
export function parseBoardOut(bytes: Uint8Array): SignalWrite[] {
  return parseReport(bytes, { bytes: BOARD_OUT_MAX_BYTES, records: BOARD_OUT_MAX_RECORDS, recordBytes: BOARD_OUT_MAX_RECORD_BYTES }, (v, bad) => {
    const { op, key, value, note, ...extra } = v;
    if (Object.keys(extra).length > 0) throw bad("has an unknown field");
    if (typeof key !== "string" || !SIGNAL_KEY_RE.test(key)) throw bad("needs a valid key");
    if (op === "clear") {
      if (value !== undefined || note !== undefined) throw bad("clears a signal, so it takes only a key");
      return { op, key };
    }
    if (op !== "set") throw bad('needs op "set" or "clear"');
    if (typeof value !== "string") throw bad("needs a text value");
    if (note !== undefined && (typeof note !== "string" || note.length > SIGNAL_NOTE_MAX)) throw bad(`has a note that isn't text of up to ${SIGNAL_NOTE_MAX} characters`);
    return { op, key, value, ...(note ? { note } : {}) };
  });
}

/** Reads a report file's JSON lines, each through `toRecord`. Throws on the first malformed one or on a limit. */
export function parseReport<T>(
  bytes: Uint8Array, max: { bytes: number; records: number; recordBytes?: number },
  toRecord: (v: Record<string, unknown>, bad: (why: string) => Error) => T,
): T[] {
  if (bytes.byteLength > max.bytes) throw new Error(`more than ${max.bytes} bytes`);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new Error("not UTF-8 text"); }
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length > max.records) throw new Error(`more than ${max.records} records`);
  return lines.map((line, i) => {
    const bad = (why: string): Error => new Error(`record ${i + 1} ${why}`);
    if (max.recordBytes !== undefined && Buffer.byteLength(line) > max.recordBytes) throw bad(`is over ${max.recordBytes} bytes`);
    let v: unknown;
    try { v = JSON.parse(line); } catch { throw bad("isn't JSON"); }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad("isn't an object");
    return toRecord(v as Record<string, unknown>, bad);
  });
}

/** Names in use by this process; the sweeps leave them alone. */
const inUse = new Set<string>();

/** A new temporary name that says whose it is. `releaseTemp` gives it up. */
export function claimTempName(ext: string): string {
  const name = `${process.pid}-${randomUUID()}${ext}`;
  inUse.add(name);
  return name;
}

/** Removes what is at a `claimTempName` path, if anything. Never lets a cleanup error replace the outcome. */
export function releaseTemp(path: string): void {
  inUse.delete(basename(path));
  // Recursive: a command may have put a folder there.
  try { rmSync(path, { recursive: true, force: true }); } catch (err) { console.warn("bean: couldn't remove a temporary file", err instanceof Error ? err.name : err); }
}

/** A temporary name whose process is gone. This pid but not ours: a container restarts under the same pid. */
export function isLeftover(name: string): boolean {
  const pid = Number(name.split("-", 1)[0]);
  return pid === process.pid ? !inUse.has(name) : !(Number.isInteger(pid) && pid > 0 && pidAlive(pid));
}

/** Runs a command with a private file it may report signals through (`BEAN_BOARD_OUT`), and hands back
 * what it wrote. A malformed report is dropped whole, with the reason; it never fails the command. */
export async function withBoardOut<T>(dir: string, run: (file: string) => Promise<T>): Promise<{ result: T; writes: BoardReport }> {
  return withReportFile(dir, async (file) => {
    const result = await run(file);
    let writes: BoardReport;
    try {
      writes = parseBoardOut(readBounded(file, BOARD_OUT_MAX_BYTES));
    } catch (err) {
      writes = { unreadable: err instanceof Error ? err.message : "unreadable" };
      console.warn(`bean: ignored a command's signals: ${writes.unreadable}`);
    }
    return { result, writes };
  });
}

/** Runs `use` with a new, empty, private file for a command to report through, and removes it after. */
export function withReportFile<T>(dir: string, use: (file: string) => Promise<T>): Promise<T> {
  return withReportPath(dir, ".jsonl", (file) => writeFileSync(file, "", { mode: 0o600, flag: "wx" }), use);
}

/** The same for whatever `make` puts at the path. */
export async function withReportPath<T>(dir: string, ext: string, make: (path: string) => void, use: (path: string) => Promise<T>): Promise<T> {
  const folder = boardOutDir(dir);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, claimTempName(ext));
  try {
    make(path);
    return await use(path);
  } finally {
    releaseTemp(path);
  }
}

/** At most one byte over the limit. The command owns the path by now: no symlink is followed, and a
 * pipe left there can't block the open. */
export function readBounded(file: string, max: number): Uint8Array {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return new Uint8Array(); // removed = nothing to report
    // Node's message names the per-run path, which would make every repeat a new refusal.
    throw new Error(code === "ELOOP" ? "not a regular file" : "the file can't be opened");
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Removes report files a crashed Bean left behind — not ones a live process is still using. */
export function sweepBoardOut(dir: string): void {
  const folder = boardOutDir(dir);
  let names: string[];
  try { names = readdirSync(folder); } catch { return; }
  for (const name of names) {
    if (isLeftover(name)) rmSync(join(folder, name), { recursive: true, force: true });
  }
}

/** Whether a process on this machine has `pid`, one we may not signal included. */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

/** What a model step that declares `writes` is told. Goes before the VERDICT / ROUTE contracts. */
export const signalContract = (decls: readonly SignalWriteDecl[]): string =>
  "\n\nBean shares what this step finds as signals. After your report, and before any final `VERDICT:` or " +
  "`ROUTE:` line, write one line per signal that is exactly `SIGNAL: <key>=<value>`, using only these:\n" +
  decls.map((d) => `- ${d.key}: ${d.values.join(", ")}`).join("\n") +
  "\nWrite each key at most once, and leave out a signal you couldn't determine.";

/** Takes the `SIGNAL:` lines out of the control lines `output` ends with (`SIGNAL:` / `VERDICT:` /
 * `ROUTE:`, blanks allowed). Anywhere else such a line is quoted text and stays. */
export function splitSignalLines(output: string): { text: string; lines: string[] } {
  const all = output.split("\n");
  const at = new Set<number>();
  for (let i = all.length - 1; i >= 0; i--) {
    const line = all[i]!.trim();
    if (line.startsWith(LINE)) at.add(i);
    else if (line && !line.startsWith("VERDICT:") && !line.startsWith("ROUTE:")) break;
  }
  if (at.size === 0) return { text: output, lines: [] };
  return { text: all.filter((_, i) => !at.has(i)).join("\n").trimEnd(), lines: all.filter((_, i) => at.has(i)).map((l) => l.trim()) };
}

/** `failedReason`, seeing past `SIGNAL:` lines written above the `FAILED:` one. */
export function failedBehindSignals(output: string): string | undefined {
  const lines = output.split("\n");
  const first = lines.findIndex((l) => l.trim() && !l.trim().startsWith(LINE));
  return first < 0 ? undefined : failedReason(lines.slice(first).join("\n"));
}

/** Checks a command's writes against what its step (or poll) declares. One undeclared write refuses
 * the whole batch; one that couldn't be read is a single refusal with the reason. */
export function judgeBatch(decls: readonly SignalWriteDecl[], writes: BoardReport, source: { sourceKind: string; stepId?: string }): RunSignals {
  if ("unreadable" in writes) return { signals: [], rejected: [{ ...source, op: "set", key: "", value: writes.unreadable }] };
  const signals: SignalMutation[] = [];
  const rejected: RejectedWrite[] = [];
  for (const w of writes) {
    const decl = decls.find((d) => d.key === w.key && (w.op === "clear" || d.values.includes(w.value)));
    if (decl) signals.push({ ...w, ttlMinutes: decl.ttlMinutes });
    else rejected.push(reject(w, source));
  }
  return { signals: rejected.length > 0 ? [] : signals, rejected };
}

/** Checks a model step's `SIGNAL:` lines, each on its own: an undeclared key or value is refused, and
 * so is every line of a key written twice. A line with no readable key can't be recorded. */
export function judgeSignalLines(decls: readonly SignalWriteDecl[], lines: readonly string[], source: { sourceKind: string; stepId?: string }): RunSignals {
  const writes = lines.flatMap((line): Extract<SignalWrite, { op: "set" }>[] => {
    const body = line.slice(LINE.length);
    const eq = body.indexOf("=");
    const key = body.slice(0, Math.max(eq, 0)).trim();
    return SIGNAL_KEY_RE.test(key) ? [{ op: "set", key, value: body.slice(eq + 1).trim() }] : [];
  });
  const seen = new Map<string, number>();
  for (const w of writes) seen.set(w.key, (seen.get(w.key) ?? 0) + 1);
  const out: RunSignals = { signals: [], rejected: [] };
  for (const w of writes) {
    const decl = decls.find((d) => d.key === w.key && d.values.includes(w.value));
    if (decl && seen.get(w.key) === 1) out.signals.push({ ...w, ttlMinutes: decl.ttlMinutes });
    else if (out.rejected.length < BOARD_OUT_MAX_RECORDS) out.rejected.push(reject(w, source));
  }
  return out;
}

/** Cut to a token's length: a refused value is shown to the owner, never used. */
const reject = (w: SignalWrite, source: { sourceKind: string; stepId?: string }): RejectedWrite =>
  ({ ...source, op: w.op, key: w.key, ...(w.op === "set" ? { value: w.value.slice(0, 40) } : {}) });
