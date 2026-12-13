// Local evidence toolkit for epic verification sprouts (#1389): an opaque Evidence-ID per run under
// ~/.bean/evidence/<id>/ (0700 dir, 0600 files), a deterministic verdict validator, a static
// report.html, and a per-epic loopback cap ledger. Screenshots/recordings never leave this
// directory — trackers and chat only ever see the Evidence-ID (see .memory/safety-evidence-store.md).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { withFileLock } from "./reminders.js";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const AC_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const MEDIA_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.(png|mp4)$/i;
const FINGERPRINT = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/; // no ':' — it delimits dedupe keys
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const REASON_MAX = 500;
export const DEFAULT_LOOPBACK_CAP = 3;
export const EVIDENCE_REF_FILE = "evidence-ref.json";

export const isEvidenceId = (id: unknown): id is string => typeof id === "string" && SAFE_ID.test(id) && !id.includes("..");
const isSafeName = isEvidenceId; // project / epic keys share the Evidence-ID charset
const isMediaFile = (f: unknown): f is string => typeof f === "string" && MEDIA_FILE.test(f) && !f.includes("..");
const isAcId = (id: unknown): id is string => typeof id === "string" && AC_ID.test(id);

export function evidenceRoot(beanDirPath: string): string { return join(beanDirPath, "evidence"); }

// ── private file IO ────────────────────────────────────────────────────────────────────────────

/** mkdir + chmod 0700 (mkdir's mode is umask-masked and ignored for an existing dir); a symlink
 * in its place is refused so the store can't be redirected elsewhere. */
async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await lstat(resolve(dir))).isSymbolicLink()) throw new Error(`evidence: ${basename(dir)} is a symlink`);
  await chmod(dir, 0o700);
}

/** Temp file (0600, O_EXCL) + rename: a reader never sees a torn file, and rename replaces a planted
 * symlink rather than writing through it. */
async function writePrivate(file: string, body: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
}

/** Opens with O_NOFOLLOW and requires a regular file — a symlink or directory is an error. */
async function openRegular(file: string): Promise<FileHandle> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    throw new Error(`evidence: ${basename(file)} is not a regular file`);
  }
  return handle;
}

async function readJson(file: string): Promise<unknown> {
  const handle = await openRegular(file);
  try {
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The file's bytes really are a PNG (8-byte signature) or an MP4 (`ftyp` box at offset 4) —
 * an empty or renamed file never counts as a capture. */
const hasMediaSignature = (file: string, head: Buffer): boolean => /\.png$/i.test(file)
  ? head.subarray(0, 8).equals(PNG_MAGIC)
  : head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp";

/** SHA-256 of a regular, non-symlink media file (streamed — recordings can be large) and whether
 * its bytes carry the PNG/MP4 signature its name claims. */
export async function inspectMedia(file: string): Promise<{ sha256: string; signatureOk: boolean }> {
  const handle = await openRegular(file);
  try {
    const hash = createHash("sha256");
    let head = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const buf = chunk as Buffer;
      if (head.length < 12) head = Buffer.concat([head, buf.subarray(0, 12 - head.length)]);
      hash.update(buf);
    }
    return { sha256: hash.digest("hex"), signatureOk: hasMediaSignature(file, head) };
  } finally {
    await handle.close();
  }
}

/** The store (and its `.epics/`) must be real directories: a symlink would point resolves, ledgers
 * and cleanup elsewhere. `resolve()` first — `lstat("/link/")` follows the link. Returns the
 * normalized root and whether it exists yet. Every store entry point goes through this. */
async function checkStore(rawRoot: string): Promise<{ root: string; exists: boolean }> {
  // Absolute only: resolve("") or a relative root would silently become the cwd, and prune deletes there.
  if (typeof rawRoot !== "string" || !isAbsolute(rawRoot)) throw new Error("evidence: the evidence store root must be an absolute path");
  const root = resolve(rawRoot);
  let exists = true;
  for (const dir of [root, join(root, ".epics")]) {
    try {
      if ((await lstat(dir)).isSymbolicLink()) throw new Error(`evidence: ${basename(dir)} in the evidence store is a symlink`);
    } catch (err) {
      if (!isMissing(err)) throw err;
      if (dir === root) { exists = false; break; }
    }
  }
  return { root, exists };
}

// Never break a held store lock (a slow prune must not lose its critical section); fail visibly instead.
const STORE_LOCK_WAIT_MS = 30_000;

// ── Evidence-ID store ──────────────────────────────────────────────────────────────────────────

/** Allocates a fresh `~/.bean/evidence/<id>/` (0700). The id is opaque: a timestamp plus random
 * hex, never derived from ticket text. */
export async function allocateEvidence(rawRoot: string, now: Date = new Date()): Promise<{ id: string; dir: string }> {
  const { root } = await checkStore(rawRoot);
  await ensurePrivateDir(root);
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const id = `ev-${stamp}-${randomBytes(4).toString("hex")}`;
  const dir = join(root, id);
  await mkdir(dir, { mode: 0o700 }); // non-recursive: a collision throws instead of sharing a dir
  await chmod(dir, 0o700);
  return { id, dir };
}

/** The directory for an Evidence-ID, or a thrown error: the id must match the strict charset and
 * name a real (non-symlink) directory directly inside `root`. Use this for every id that came from
 * a ticket, a todo, or a model. */
export async function resolveEvidence(rawRoot: string, id: unknown): Promise<string> {
  if (!isEvidenceId(id)) throw new Error("evidence: invalid Evidence-ID");
  const { root } = await checkStore(rawRoot);
  const dir = join(root, id);
  const st = await lstat(dir).catch((err: unknown) => {
    if (isMissing(err)) throw new Error(`evidence: no evidence for ${id}`);
    throw err;
  });
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`evidence: ${id} is not a directory`);
  if ((await realpath(dir)) !== join(await realpath(root), id)) throw new Error(`evidence: ${id} escapes the evidence store`);
  return dir;
}

/** Writes `{ evidenceId }` into a sprout's per-todo scratch dir, so project-less steps share one
 * run's id with no global pointer. */
export async function writeEvidenceRef(scratchDir: string, id: string): Promise<void> {
  if (!isEvidenceId(id)) throw new Error("evidence: invalid Evidence-ID");
  await writePrivate(join(scratchDir, EVIDENCE_REF_FILE), JSON.stringify({ evidenceId: id }) + "\n");
}

/** The scratch dir's Evidence-ID, `null` when no ref was written; a malformed ref throws. */
export async function readEvidenceRef(scratchDir: string): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = await readJson(join(scratchDir, EVIDENCE_REF_FILE));
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  const id = (parsed as { evidenceId?: unknown } | null)?.evidenceId;
  if (!isEvidenceId(id)) throw new Error("evidence: evidence-ref.json holds an invalid Evidence-ID");
  return id;
}

// ── ACs + manifest ─────────────────────────────────────────────────────────────────────────────

export interface AcceptanceCriterion { id: string; text: string }
/** Factual metadata only — no tester narrative: the verifier judges the media, not a description of it. */
export interface ManifestFile { file: string; sha256: string; acs: string[]; capturedAt: string }
export interface EvidenceManifest { evidenceId: string; files: ManifestFile[] }

const hasOnlyKeys = (o: object, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseAcs(raw: unknown): AcceptanceCriterion[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("evidence: acs.json must be a non-empty array");
  const seen = new Set<string>();
  return raw.map((a) => {
    if (!isObject(a) || !isAcId(a.id) || typeof a.text !== "string") throw new Error("evidence: acs.json entry needs { id, text }");
    if (seen.has(a.id)) throw new Error(`evidence: duplicate AC ${a.id} in acs.json`);
    seen.add(a.id);
    return { id: a.id, text: a.text };
  });
}

export function parseManifest(raw: unknown): EvidenceManifest {
  if (!isObject(raw) || !hasOnlyKeys(raw, ["evidenceId", "files"]) || !isEvidenceId(raw.evidenceId) || !Array.isArray(raw.files)) {
    throw new Error("evidence: manifest.json must be { evidenceId, files }");
  }
  const seen = new Set<string>();
  const files = raw.files.map((f) => {
    const ok = isObject(f) && hasOnlyKeys(f, ["file", "sha256", "acs", "capturedAt"]) && isMediaFile(f.file)
      && typeof f.sha256 === "string" && SHA256.test(f.sha256) && Array.isArray(f.acs) && f.acs.every(isAcId)
      && typeof f.capturedAt === "string" && ISO_UTC.test(f.capturedAt) && !Number.isNaN(Date.parse(f.capturedAt));
    if (!ok) throw new Error("evidence: manifest entry must be exactly { file (png/mp4), sha256, acs, capturedAt }");
    const entry = f as unknown as ManifestFile;
    if (seen.has(entry.file)) throw new Error(`evidence: ${entry.file} listed twice in manifest.json`);
    seen.add(entry.file);
    return { file: entry.file, sha256: entry.sha256, acs: [...entry.acs], capturedAt: entry.capturedAt };
  });
  return { evidenceId: raw.evidenceId, files };
}

export async function writeAcs(dir: string, acs: AcceptanceCriterion[]): Promise<void> {
  await writePrivate(join(dir, "acs.json"), JSON.stringify(parseAcs(acs), null, 2) + "\n");
}

export async function readManifest(dir: string): Promise<EvidenceManifest> {
  try {
    return parseManifest(await readJson(join(dir, "manifest.json")));
  } catch (err) {
    if (isMissing(err)) return { evidenceId: basename(dir), files: [] };
    throw err;
  }
}

/** Adds (or re-hashes) a captured PNG/MP4 already saved in the evidence dir: chmods it 0600 and
 * records its hash, AC ids and capture time in manifest.json. */
export async function recordEvidenceFile(dir: string, file: string, acs: string[], now: Date = new Date()): Promise<ManifestFile> {
  if (!isMediaFile(file)) throw new Error("evidence: evidence files must be .png or .mp4 with a plain name");
  if (!acs.every(isAcId)) throw new Error("evidence: invalid AC id");
  const path = join(dir, file);
  const { sha256, signatureOk } = await inspectMedia(path);
  if (!signatureOk) throw new Error(`evidence: ${file} is not a valid ${file.slice(-3).toUpperCase()}`);
  await chmod(path, 0o600);
  const manifest = await readManifest(dir);
  const entry: ManifestFile = { file, sha256, acs: [...acs], capturedAt: now.toISOString() };
  manifest.files = [...manifest.files.filter((f) => f.file !== file), entry];
  await writePrivate(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return entry;
}

// ── verdict validator ──────────────────────────────────────────────────────────────────────────

export type AcStatus = "pass" | "fail" | "inconclusive";
export type VerificationOutcome = "verified" | "defect" | "inconclusive";
export interface AcVerdict { ac: string; status: AcStatus; file?: string; reason: string }
/** `media` = the manifest files that validated (regular, hash-matching, real PNG/MP4) — the only ones the report shows. */
export interface Verdict { evidenceId: string; outcome: VerificationOutcome; results: AcVerdict[]; media: string[]; validatedAt: string }

// Untrusted verifier text: no control characters, one line, capped.
const cleanReason = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
const cell = (s: string): string => s.trim().replace(/^`(.*)`$/, "$1").trim();

/** Validates raw verifier output — exactly one `AC-id | PASS|FAIL|INCONCLUSIVE | evidence-file | reason`
 * line per AC, all four fields filled (`-` as the file of an INCONCLUSIVE; markdown table pipes and
 * backticks tolerated; other lines ignored) — against acs.json and manifest.json in `dir`. A PASS or
 * FAIL must cite a manifest-listed file captured for that AC that is still a regular, non-symlink
 * PNG/MP4 with the recorded hash; anything else is downgraded to `inconclusive`. Outcome: any
 * inconclusive AC → `inconclusive` (incomplete output never triggers an automatic repair), else any
 * FAIL → `defect`, else `verified`. An invalid manifest makes every PASS/FAIL inconclusive. */
export async function validateVerdict(dir: string, raw: string, now: Date = new Date()): Promise<Verdict> {
  const acs = parseAcs(await readJson(join(dir, "acs.json")));
  const evidenceId = basename(dir);
  let files: ManifestFile[] = [];
  let manifestProblem = "";
  try {
    const manifest = await readManifest(dir);
    if (manifest.evidenceId !== evidenceId) throw new Error("evidence: manifest.json belongs to another Evidence-ID");
    files = manifest.files;
  } catch (err) {
    manifestProblem = `manifest.json is invalid (${(err as Error).message.replace(/^evidence: /, "")})`;
  }
  const valid = new Map<string, ManifestFile>();
  for (const f of files) {
    const seen = await inspectMedia(join(dir, f.file)).catch(() => null);
    if (seen?.signatureOk && seen.sha256 === f.sha256) valid.set(f.file, f);
  }
  const listed = new Set(files.map((f) => f.file));
  const known = new Set(acs.map((a) => a.id));
  const lines = new Map<string, string[][]>();
  for (const line of raw.split(/\r?\n/)) {
    const cells = line.trim().replace(/^[-*]\s+/, "").replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell);
    const ac = cells[0] ?? "";
    if (known.has(ac)) lines.set(ac, [...(lines.get(ac) ?? []), cells]);
  }
  const results: AcVerdict[] = [];
  for (const { id } of acs) {
    const found = lines.get(id) ?? [];
    const inconclusive = (reason: string, file?: string): AcVerdict => ({ ac: id, status: "inconclusive", ...(file ? { file } : {}), reason });
    const cells = found[0];
    if (!cells) { results.push(inconclusive("no verdict line")); continue; }
    if (found.length > 1) { results.push(inconclusive("duplicate verdict lines")); continue; }
    const [, status = "", file = "", rawReason = ""] = cells;
    const reason = cleanReason(rawReason);
    if (cells.length !== 4 || !file || !reason || !["PASS", "FAIL", "INCONCLUSIVE"].includes(status)) { results.push(inconclusive("malformed verdict line")); continue; }
    if (status === "INCONCLUSIVE") { results.push(inconclusive(reason, valid.has(file) ? file : undefined)); continue; }
    if (manifestProblem) { results.push(inconclusive(manifestProblem)); continue; }
    if (!listed.has(file)) { results.push(inconclusive(`${status} cites no manifest-listed evidence`)); continue; }
    const entry = valid.get(file);
    if (!entry) { results.push(inconclusive(`${status} cites evidence that is missing, not a real PNG/MP4 file, or changed`)); continue; }
    if (!entry.acs.includes(id)) { results.push(inconclusive(`${status} cites evidence not captured for ${id}`, file)); continue; }
    results.push({ ac: id, status: status === "PASS" ? "pass" : "fail", file, reason });
  }
  const outcome: VerificationOutcome = results.some((r) => r.status === "inconclusive") ? "inconclusive"
    : results.some((r) => r.status === "fail") ? "defect" : "verified";
  return { evidenceId, outcome, results, media: [...valid.keys()], validatedAt: now.toISOString() };
}

/** Validates the verifier output, then writes verdict.json and report.html into `dir`. */
export async function finalizeVerdict(dir: string, raw: string, now: Date = new Date()): Promise<Verdict> {
  const verdict = await validateVerdict(dir, raw, now);
  await writePrivate(join(dir, "verdict.json"), JSON.stringify(verdict, null, 2) + "\n");
  await writeEvidenceReport(dir);
  return verdict;
}

// ── report.html ────────────────────────────────────────────────────────────────────────────────

const HTML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => HTML_ESC[c]!);
// file: as well as 'self' — browsers treat a file:// page's origin as opaque, so 'self' alone may not match its siblings.
export const REPORT_CSP = "default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** A self-contained static page: every value escaped, no scripts or remote resources, media only
 * via relative `./` links to the files the validator accepted (`verdict.media`). */
export function renderEvidenceReport(acs: AcceptanceCriterion[], manifest: EvidenceManifest, verdict: Verdict): string {
  const allowed = new Set(verdict.media.filter(isMediaFile));
  const href = (file: string): string => `./${encodeURIComponent(file)}`;
  const media = (file: string): string => !allowed.has(file) ? ""
    : /\.mp4$/i.test(file) ? `<video controls preload="metadata" src="${escapeHtml(href(file))}"></video>`
    : `<a href="${escapeHtml(href(file))}"><img src="${escapeHtml(href(file))}" alt="${escapeHtml(file)}"></a>`;
  const textOf = new Map(acs.map((a) => [a.id, a.text]));
  const rows = verdict.results.map((r) => `<tr class="${escapeHtml(r.status)}"><td>${escapeHtml(r.ac)}</td><td>${escapeHtml(textOf.get(r.ac) ?? "")}</td>`
    + `<td>${escapeHtml(r.status.toUpperCase())}</td><td>${escapeHtml(r.reason)}</td>`
    + `<td>${r.file && allowed.has(r.file) ? `<a href="${escapeHtml(href(r.file))}">${escapeHtml(r.file)}</a>` : ""}</td></tr>`).join("\n");
  const gallery = manifest.files.filter((f) => allowed.has(f.file)).map((f) => `<figure>${media(f.file)}<figcaption>${escapeHtml(f.file)} · ${escapeHtml(f.acs.join(", "))}`
    + ` · ${escapeHtml(f.capturedAt)} · sha256 ${escapeHtml(f.sha256.slice(0, 12))}</figcaption></figure>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">
<meta name="referrer" content="no-referrer">
<title>Verification ${escapeHtml(verdict.evidenceId)}</title>
<style>
body{font:14px/1.5 -apple-system,system-ui,sans-serif;margin:2rem;color:#222}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem;text-align:left;vertical-align:top}
tr.pass td:nth-child(3){color:#1a7f37}tr.fail td:nth-child(3){color:#cf222e}tr.inconclusive td:nth-child(3){color:#9a6700}
figure{display:inline-block;margin:.5rem;max-width:480px}img,video{max-width:100%;border:1px solid #ccc}figcaption{font-size:12px;color:#555;word-break:break-all}
</style>
</head>
<body>
<h1>Verification — ${escapeHtml(verdict.outcome)}</h1>
<p>Evidence-ID: <code>${escapeHtml(verdict.evidenceId)}</code> · validated ${escapeHtml(verdict.validatedAt)}</p>
<table>
<thead><tr><th>AC</th><th>Criterion</th><th>Status</th><th>Reason</th><th>Evidence</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<h2>Evidence</h2>
${gallery}
</body>
</html>
`;
}

// Private to finalizeVerdict: `verdict.media` is only trustworthy right after validation.
async function writeEvidenceReport(dir: string): Promise<string> {
  const acs = parseAcs(await readJson(join(dir, "acs.json")));
  const verdict = await readJson(join(dir, "verdict.json")) as Verdict;
  const file = join(dir, "report.html");
  const manifest = await readManifest(dir).catch((): EvidenceManifest => ({ evidenceId: basename(dir), files: [] }));
  await writePrivate(file, renderEvidenceReport(acs, manifest, verdict));
  return file;
}

// ── per-epic loopback ledger ───────────────────────────────────────────────────────────────────

export interface LoopbackRound { round: number; fingerprint: string; startedAt: string; completedAt?: string }
export interface LedgerDefect { ac: string; fingerprint: string; evidenceId: string; round: number; state: "open" | "closed"; ref?: string }
export interface EpicLedger { project: string; epic: string; rounds: LoopbackRound[]; lastVerifiedFingerprint?: string; defects: Record<string, LedgerDefect> }
export interface EpicKey { project: string; epic: string }

function checkEpicKey({ project, epic }: EpicKey): void {
  if (!isSafeName(project) || !isSafeName(epic)) throw new Error("evidence: project/epic must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}");
}
function checkFingerprint(fingerprint: string): void {
  if (!FINGERPRINT.test(fingerprint)) throw new Error("evidence: invalid fingerprint");
}

const epicsDir = (root: string): string => join(root, ".epics");
export function epicLedgerFile(root: string, key: EpicKey): string {
  checkEpicKey(key);
  return join(epicsDir(root), `${key.project}-${key.epic}.json`);
}

/** `<project>:<epic>:<ac-id>:<fingerprint>` — embed `dedupeMarker(key)` in a filed defect so a retry
 * can find it on the tracker before creating another. */
export function dedupeKey(key: EpicKey, ac: string, fingerprint: string): string {
  checkEpicKey(key);
  checkFingerprint(fingerprint);
  if (!isAcId(ac)) throw new Error("evidence: invalid AC id");
  return `${key.project}:${key.epic}:${ac}:${fingerprint}`;
}
export const dedupeMarker = (key: string): string => `<!-- bean-verify:${key} -->`;
const MARKER = /<!-- bean-verify:([A-Za-z0-9._-]+:[A-Za-z0-9._-]+:[A-Za-z0-9._-]+:[A-Za-z0-9._@-]+) -->/g;
/** Every dedupe key embedded in a tracker body (an issue/comment text). */
export const findDedupeKeys = (text: string): string[] => [...text.matchAll(MARKER)].map((m) => m[1]!);

function parseLedger(raw: unknown, key: EpicKey): EpicLedger {
  // Same file name for project "a-b"/epic "c" and "a"/"b-c": the stored key catches that.
  if (!isObject(raw) || raw.project !== key.project || raw.epic !== key.epic || !Array.isArray(raw.rounds) || !isObject(raw.defects)) {
    throw new Error(`evidence: ledger for ${key.project}-${key.epic} is invalid or belongs to another epic`);
  }
  return raw as unknown as EpicLedger;
}

export async function loadEpicLedger(rawRoot: string, key: EpicKey): Promise<EpicLedger> {
  const { root } = await checkStore(rawRoot);
  try {
    return parseLedger(await readJson(epicLedgerFile(root, key)), key);
  } catch (err) {
    if (isMissing(err)) return { project: key.project, epic: key.epic, rounds: [], defects: {} };
    throw err;
  }
}

// One lock for every ledger and for pruning: a defect can't be pinned between prune's pin snapshot and its delete.
const storeLock = (root: string): string => join(epicsDir(root), "store");

/** Load → mutate → save under the store's cross-process lock, so parallel sprout workers can't both
 * take the last round under the cap or drop each other's defect records. */
async function updateEpicLedger<T>(rawRoot: string, key: EpicKey, fn: (ledger: EpicLedger) => T | Promise<T>): Promise<T> {
  const { root } = await checkStore(rawRoot);
  const file = epicLedgerFile(root, key);
  await ensurePrivateDir(root);
  await ensurePrivateDir(epicsDir(root));
  return withFileLock(storeLock(root), async () => {
    const ledger = await loadEpicLedger(root, key);
    const out = await fn(ledger);
    await writePrivate(file, JSON.stringify(ledger, null, 2) + "\n");
    return out;
  }, { failAfterMs: STORE_LOCK_WAIT_MS });
}

export type RoundStart =
  | { status: "started" | "resumed" | "completed"; round: number; cap: number }
  | { status: "capped"; rounds: number; cap: number };

/** Claims the automatic repair round for `fingerprint`. A retry of an unfinished round resumes it
 * (counted once); a completed round is terminal (`completed` — nothing more to file); a new
 * fingerprint takes a new round only while fewer than `cap` rounds were used — rounds are never
 * reset by new SHAs. */
export async function beginLoopbackRound(root: string, key: EpicKey, fingerprint: string, opts: { cap?: number; now?: Date } = {}): Promise<RoundStart> {
  checkFingerprint(fingerprint);
  const cap = opts.cap ?? DEFAULT_LOOPBACK_CAP;
  if (!Number.isInteger(cap) || cap < 0) throw new Error("evidence: cap must be a non-negative integer");
  return updateEpicLedger(root, key, (ledger): RoundStart => {
    const existing = ledger.rounds.find((r) => r.fingerprint === fingerprint);
    if (existing) return { status: existing.completedAt ? "completed" : "resumed", round: existing.round, cap };
    if (ledger.rounds.length >= cap) return { status: "capped", rounds: ledger.rounds.length, cap };
    const round = ledger.rounds.length + 1;
    ledger.rounds.push({ round, fingerprint, startedAt: (opts.now ?? new Date()).toISOString() });
    return { status: "started", round, cap };
  });
}

export function completeLoopbackRound(root: string, key: EpicKey, fingerprint: string, now: Date = new Date()): Promise<void> {
  return updateEpicLedger(root, key, (ledger) => {
    const round = ledger.rounds.find((r) => r.fingerprint === fingerprint);
    if (!round) throw new Error(`evidence: no loopback round for ${fingerprint}`);
    round.completedAt ??= now.toISOString();
  });
}

/** Records a filed (or found-on-retry) defect under its unfinished round and pins its Evidence-ID
 * against cleanup (the evidence must still exist). Idempotent: a known key keeps its record (a later
 * `ref` fills a missing one). */
export function recordDefect(root: string, key: EpicKey, d: { ac: string; fingerprint: string; evidenceId: string; ref?: string }): Promise<{ key: string; created: boolean }> {
  const dk = dedupeKey(key, d.ac, d.fingerprint);
  if (!isEvidenceId(d.evidenceId)) throw new Error("evidence: invalid Evidence-ID");
  return updateEpicLedger(root, key, async (ledger) => {
    const known = ledger.defects[dk];
    if (known) {
      if (d.ref && !known.ref) known.ref = d.ref;
      return { key: dk, created: false };
    }
    const round = ledger.rounds.find((r) => r.fingerprint === d.fingerprint);
    if (!round) throw new Error(`evidence: begin a loopback round for ${d.fingerprint} before recording defects`);
    if (round.completedAt) throw new Error(`evidence: loopback round ${round.round} is already completed`);
    await resolveEvidence(root, d.evidenceId);
    ledger.defects[dk] = { ac: d.ac, fingerprint: d.fingerprint, evidenceId: d.evidenceId, round: round.round, state: "open", ...(d.ref ? { ref: d.ref } : {}) };
    return { key: dk, created: true };
  });
}

/** Marks a defect closed, un-pinning its Evidence-ID. */
export function closeDefect(root: string, key: EpicKey, dedupe: string): Promise<boolean> {
  return updateEpicLedger(root, key, (ledger) => {
    const d = ledger.defects[dedupe];
    if (!d || d.state === "closed") return false;
    d.state = "closed";
    return true;
  });
}

export function recordVerified(root: string, key: EpicKey, fingerprint: string): Promise<void> {
  checkFingerprint(fingerprint);
  return updateEpicLedger(root, key, (ledger) => { ledger.lastVerifiedFingerprint = fingerprint; });
}

// ── retention ──────────────────────────────────────────────────────────────────────────────────

/** Evidence-IDs pinned by an open defect in any epic ledger. An unreadable ledger throws — better
 * no cleanup than deleting evidence an open defect points at. */
export async function pinnedEvidenceIds(rawRoot: string): Promise<Set<string>> {
  const { root } = await checkStore(rawRoot);
  const pinned = new Set<string>();
  let files: string[];
  try {
    files = await readdir(epicsDir(root));
  } catch (err) {
    if (isMissing(err)) return pinned;
    throw err;
  }
  for (const f of files.filter((n) => n.endsWith(".json"))) {
    const raw = await readJson(join(epicsDir(root), f));
    if (!isObject(raw) || !isObject(raw.defects)) throw new Error(`evidence: unreadable ledger ${f}`);
    for (const d of Object.values(raw.defects) as LedgerDefect[]) if (d.state === "open") pinned.add(d.evidenceId);
  }
  return pinned;
}

/** Deletes evidence dirs last modified more than `maxAgeMs` ago, skipping open-defect pins,
 * symlinks and anything that isn't an Evidence-ID dir. Pins are read and doomed dirs moved aside
 * (a fast rename to `.trash-<id>`) under the ledger lock; the slow delete of exactly those happens
 * after it. Returns the removed ids. */
export async function pruneEvidence(rawRoot: string, maxAgeMs: number, now: Date = new Date()): Promise<string[]> {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error("evidence: maxAgeMs must be a non-negative number");
  const { root, exists } = await checkStore(rawRoot);
  if (!exists) return [];
  await ensurePrivateDir(epicsDir(root));
  const removed = await withFileLock(storeLock(root), async () => {
    const pinned = await pinnedEvidenceIds(root);
    const doomed: string[] = [];
    for (const id of await readdir(root)) {
      if (!isEvidenceId(id) || pinned.has(id)) continue;
      const st = await lstat(join(root, id));
      if (st.isSymbolicLink() || !st.isDirectory() || now.getTime() - st.mtimeMs <= maxAgeMs) continue;
      await rename(join(root, id), join(root, `.trash-${id}`));
      doomed.push(id);
    }
    return doomed;
  }, { failAfterMs: STORE_LOCK_WAIT_MS });
  for (const id of removed) await rm(join(root, `.trash-${id}`), { recursive: true, force: true });
  return removed;
}
