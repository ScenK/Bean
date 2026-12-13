import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  allocateEvidence, beginLoopbackRound, closeDefect, completeLoopbackRound, dedupeKey, dedupeMarker, epicLedgerFile,
  escapeHtml, finalizeVerdict, findDedupeKeys, isEvidenceId, loadEpicLedger, parseManifest, pruneEvidence, readEvidenceRef,
  recordDefect, recordEvidenceFile, recordVerified, renderEvidenceReport, resolveEvidence, validateVerdict, writeAcs,
  writeEvidenceRef, REPORT_CSP,
} from "../src/evidence.js";
import { withFileLock } from "../src/reminders.js";

const PNG = (tag: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
const MP4 = (tag: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.from(tag)]);
const mode = async (p: string): Promise<number> => (await stat(p)).mode & 0o777;
const EPIC = { project: "Bean", epic: "1385" };
let root: string;

beforeEach(async () => {
  root = join(await mkdtemp(join(tmpdir(), "bean-ev-")), "evidence");
});

/** An evidence dir with two ACs and one screenshot per AC. */
async function seeded(): Promise<{ id: string; dir: string }> {
  const ev = await allocateEvidence(root);
  await writeAcs(ev.dir, [{ id: "AC-1", text: "Shows the <b>toggle</b>" }, { id: "AC-2", text: "Saves it" }]);
  await writeFile(join(ev.dir, "ac1.png"), PNG("1"));
  await writeFile(join(ev.dir, "ac2.mp4"), MP4("2"));
  await recordEvidenceFile(ev.dir, "ac1.png", ["AC-1"]);
  await recordEvidenceFile(ev.dir, "ac2.mp4", ["AC-2"]);
  return ev;
}

describe("Evidence-ID store", () => {
  it("allocates opaque 0700 dirs and resolves them back", async () => {
    const ev = await allocateEvidence(root);
    expect(isEvidenceId(ev.id)).toBe(true);
    expect(await mode(root)).toBe(0o700);
    expect(await mode(ev.dir)).toBe(0o700);
    expect(await resolveEvidence(root, ev.id)).toBe(ev.dir);
  });

  it("rejects invalid ids, traversal, symlinks and missing dirs", async () => {
    const ev = await allocateEvidence(root);
    for (const bad of ["", "..", "../x", "a/b", "a..b", ".hidden", "-x", "x".repeat(65), 42, null]) {
      await expect(resolveEvidence(root, bad)).rejects.toThrow(/invalid Evidence-ID/);
    }
    const outside = await mkdtemp(join(tmpdir(), "bean-ev-out-"));
    await symlink(outside, join(root, "linked"));
    await expect(resolveEvidence(root, "linked")).rejects.toThrow(/not a directory/);
    await expect(resolveEvidence(root, "nope")).rejects.toThrow(/no evidence/);
    expect(await resolveEvidence(root, ev.id)).toBe(ev.dir);
  });

  it("refuses a symlinked evidence root for resolve and prune", async () => {
    const real = await mkdtemp(join(tmpdir(), "bean-ev-real-"));
    await mkdir(join(real, "victim"));
    await utimes(join(real, "victim"), new Date(0), new Date(0));
    const linkedRoot = join(await mkdtemp(join(tmpdir(), "bean-ev-")), "evidence");
    await symlink(real, linkedRoot);
    for (const r of [linkedRoot, `${linkedRoot}/`, `${linkedRoot}/.`]) { // a trailing slash makes lstat follow the link
      await expect(resolveEvidence(r, "victim")).rejects.toThrow(/symlink/);
      await expect(pruneEvidence(r, 0)).rejects.toThrow(/symlink/);
      await expect(loadEpicLedger(r, EPIC)).rejects.toThrow(/symlink/);
      await expect(allocateEvidence(r)).rejects.toThrow(/symlink/);
    }
    expect((await stat(join(real, "victim"))).isDirectory()).toBe(true);
  });

  it("refuses an empty or relative store root — it would resolve to the cwd", async () => {
    for (const r of ["", "  ", ".", "evidence", "./evidence"]) {
      await expect(pruneEvidence(r, 0)).rejects.toThrow(/absolute path/);
      await expect(resolveEvidence(r, "packages")).rejects.toThrow(/absolute path/);
      await expect(loadEpicLedger(r, EPIC)).rejects.toThrow(/absolute path/);
      await expect(allocateEvidence(r)).rejects.toThrow(/absolute path/);
      await expect(beginLoopbackRound(r, EPIC, "f1")).rejects.toThrow(/absolute path/);
    }
  });

  it("refuses a symlinked .epics dir for ledgers and prune", async () => {
    await allocateEvidence(root);
    const elsewhere = await mkdtemp(join(tmpdir(), "bean-ev-out-"));
    await symlink(elsewhere, join(root, ".epics"));
    await expect(loadEpicLedger(root, EPIC)).rejects.toThrow(/symlink/);
    await expect(beginLoopbackRound(root, EPIC, "f1")).rejects.toThrow(/symlink/);
    await expect(pruneEvidence(root, 0)).rejects.toThrow(/symlink/);
  });

  it("writes and reads evidence-ref.json (0600), null when absent, throws on a bad id", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "bean-ev-scratch-"));
    expect(await readEvidenceRef(scratch)).toBeNull();
    await writeEvidenceRef(scratch, "ev-1");
    expect(await readEvidenceRef(scratch)).toBe("ev-1");
    expect(await mode(join(scratch, "evidence-ref.json"))).toBe(0o600);
    await expect(writeEvidenceRef(scratch, "../x")).rejects.toThrow();
    await writeFile(join(scratch, "evidence-ref.json"), JSON.stringify({ evidenceId: "../../etc" }));
    await expect(readEvidenceRef(scratch)).rejects.toThrow(/invalid Evidence-ID/);
  });

  it("refuses a symlinked evidence-ref.json", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "bean-ev-scratch-"));
    const elsewhere = join(scratch, "real.json");
    await writeFile(elsewhere, JSON.stringify({ evidenceId: "ev-1" }));
    await symlink(elsewhere, join(scratch, "evidence-ref.json"));
    await expect(readEvidenceRef(scratch)).rejects.toThrow();
  });
});

describe("manifest", () => {
  it("records hashes with 0600 files and 0600 JSON", async () => {
    const { dir } = await seeded();
    const manifest = parseManifest(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
    expect(manifest.files.map((f) => f.file)).toEqual(["ac1.png", "ac2.mp4"]);
    expect(manifest.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await mode(join(dir, "manifest.json"))).toBe(0o600);
    expect(await mode(join(dir, "acs.json"))).toBe(0o600);
    expect(await mode(join(dir, "ac1.png"))).toBe(0o600);
  });

  it("accepts factual metadata only — narrative fields, odd names and non-media are rejected", () => {
    const file = { file: "a.png", sha256: "a".repeat(64), acs: ["AC-1"], capturedAt: "2026-12-13T00:00:00Z" };
    expect(parseManifest({ evidenceId: "ev-1", files: [file] }).files).toHaveLength(1);
    expect(() => parseManifest({ evidenceId: "ev-1", files: [{ ...file, notes: "looks fine to me" }] })).toThrow();
    expect(() => parseManifest({ evidenceId: "ev-1", summary: "all good", files: [] })).toThrow();
    for (const name of ["../a.png", "a.txt", "sub/a.png", ".a.png"]) {
      expect(() => parseManifest({ evidenceId: "ev-1", files: [{ ...file, file: name }] })).toThrow();
    }
    expect(() => parseManifest({ evidenceId: "ev-1", files: [file, file] })).toThrow(/twice/);
    expect(() => parseManifest({ evidenceId: "ev-1", files: [{ ...file, capturedAt: "all tests passed 2026-12-13" }] })).toThrow();
  });

  it("refuses to record a symlinked capture", async () => {
    const ev = await allocateEvidence(root);
    const secret = join(await mkdtemp(join(tmpdir(), "bean-ev-out-")), "secret.png");
    await writeFile(secret, PNG("x"));
    await symlink(secret, join(ev.dir, "leak.png"));
    await expect(recordEvidenceFile(ev.dir, "leak.png", ["AC-1"])).rejects.toThrow();
    await expect(recordEvidenceFile(ev.dir, "../leak.png", ["AC-1"])).rejects.toThrow(/png or .mp4/);
  });
});

describe("validateVerdict", () => {
  it("verifies when every AC passes with its own hashed evidence (table pipes + backticks tolerated)", async () => {
    const { dir, id } = await seeded();
    const raw = "Here is my verdict:\n| AC | Status | File | Reason |\n|---|---|---|---|\n| `AC-1` | PASS | `ac1.png` | toggle visible |\n| AC-2 | PASS | ac2.mp4 | saved |\n";
    const v = await validateVerdict(dir, raw);
    expect(v).toMatchObject({ evidenceId: id, outcome: "verified" });
    expect(v.results.map((r) => r.status)).toEqual(["pass", "pass"]);
  });

  it("reports a defect for a well-cited FAIL", async () => {
    const { dir } = await seeded();
    const v = await validateVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-2 | FAIL | ac2.mp4 | not saved after reload");
    expect(v.outcome).toBe("defect");
    expect(v.results[1]).toEqual({ ac: "AC-2", status: "fail", file: "ac2.mp4", reason: "not saved after reload" });
  });

  it("downgrades missing, duplicate and malformed lines to inconclusive", async () => {
    const { dir } = await seeded();
    expect((await validateVerdict(dir, "AC-1 | PASS | ac1.png | ok")).results[1]).toMatchObject({ status: "inconclusive", reason: "no verdict line" });
    const dup = await validateVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-1 | FAIL | ac1.png | no\nAC-2 | PASS | ac2.mp4 | ok");
    expect(dup.results[0]).toMatchObject({ status: "inconclusive", reason: "duplicate verdict lines" });
    expect(dup.outcome).toBe("inconclusive");
    const bad = await validateVerdict(dir, "AC-1 | pass | ac1.png | ok\nAC-2 | PASS");
    expect(bad.results.map((r) => r.reason)).toEqual(["malformed verdict line", "malformed verdict line"]);
    expect((await validateVerdict(dir, "I could not decide.")).outcome).toBe("inconclusive");
    const strict = await validateVerdict(dir, "AC-1 | PASS | ac1.png | \nAC-2 | PASS | ac2.mp4 | ok | extra");
    expect(strict.results.map((r) => r.reason)).toEqual(["malformed verdict line", "malformed verdict line"]);
    // a valid FAIL never triggers a repair while coverage is incomplete
    expect((await validateVerdict(dir, "AC-2 | FAIL | ac2.mp4 | broken")).outcome).toBe("inconclusive");
  });

  it("downgrades uncited, unlisted, wrong-AC, changed and symlinked evidence — for PASS and FAIL alike", async () => {
    const { dir } = await seeded();
    const reasons = async (raw: string): Promise<string[]> => (await validateVerdict(dir, raw)).results.map((r) => r.reason);
    expect(await reasons("AC-1 | PASS | - | trust me\nAC-2 | FAIL | other.png | broken")).toEqual([
      "PASS cites no manifest-listed evidence", "FAIL cites no manifest-listed evidence",
    ]);
    expect((await reasons("AC-1 | PASS | ac2.mp4 | ok\nAC-2 | PASS | ac2.mp4 | ok"))[0]).toMatch(/not captured for AC-1/);
    await writeFile(join(dir, "ac1.png"), PNG("tampered"));
    expect((await reasons("AC-1 | FAIL | ac1.png | broken\nAC-2 | PASS | ac2.mp4 | ok"))[0]).toMatch(/changed/);
    expect((await validateVerdict(dir, "AC-1 | FAIL | ac1.png | broken\nAC-2 | PASS | ac2.mp4 | ok")).media).toEqual(["ac2.mp4"]);
    const outside = join(await mkdtemp(join(tmpdir(), "bean-ev-out-")), "x.mp4");
    await writeFile(outside, MP4("2"));
    await rm(join(dir, "ac2.mp4"));
    await symlink(outside, join(dir, "ac2.mp4"));
    const v = await validateVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-2 | FAIL | ac2.mp4 | broken");
    expect(v.results[1]).toMatchObject({ status: "inconclusive" });
    expect(v.outcome).toBe("inconclusive");
  });

  it("treats empty or mislabelled captures as invalid evidence", async () => {
    const { dir } = await seeded();
    await expect(recordEvidenceFile(dir, "ac2.mp4", ["AC-2"])).resolves.toBeDefined();
    await writeFile(join(dir, "empty.png"), "");
    await expect(recordEvidenceFile(dir, "empty.png", ["AC-1"])).rejects.toThrow(/not a valid PNG/);
    await writeFile(join(dir, "fake.mp4"), PNG("really a png"));
    await expect(recordEvidenceFile(dir, "fake.mp4", ["AC-1"])).rejects.toThrow(/not a valid MP4/);
    // an empty file slipped into the manifest by hand, hash and all, still isn't evidence
    const manifest = parseManifest(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
    manifest.files[0] = { ...manifest.files[0]!, file: "empty.png", sha256: createHash("sha256").update("").digest("hex") };
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
    const v = await validateVerdict(dir, "AC-1 | PASS | empty.png | ok\nAC-2 | PASS | ac2.mp4 | ok");
    expect(v.results[0]).toMatchObject({ status: "inconclusive", reason: expect.stringMatching(/not a real PNG\/MP4/) });
    expect(v.outcome).toBe("inconclusive");
  });

  it("turns an invalid manifest into inconclusive results and still writes the report", async () => {
    const { dir } = await seeded();
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ evidenceId: "ev-other", files: [] }));
    const v = await finalizeVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-2 | FAIL | ac2.mp4 | broken");
    expect(v.outcome).toBe("inconclusive");
    expect(v.results[0]!.reason).toMatch(/manifest.json is invalid/);
    expect(v.media).toEqual([]);
    const html = await readFile(join(dir, "report.html"), "utf8");
    expect(html).not.toContain("./ac1.png");
  });

  it("strips control characters from the verifier's reason and caps it", async () => {
    const { dir } = await seeded();
    const v = await validateVerdict(dir, `AC-1 | INCONCLUSIVE | - | blurry\u0007 shot\nAC-2 | PASS | ac2.mp4 | ${"x".repeat(900)}`);
    expect(v.results[0]).toMatchObject({ status: "inconclusive", reason: "blurry shot" });
    expect(v.results[1]!.reason).toHaveLength(500);
  });

  it("finalizeVerdict writes verdict.json and report.html (0600)", async () => {
    const { dir } = await seeded();
    await finalizeVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-2 | PASS | ac2.mp4 | ok");
    expect(JSON.parse(await readFile(join(dir, "verdict.json"), "utf8")).outcome).toBe("verified");
    expect(await mode(join(dir, "report.html"))).toBe(0o600);
    const html = await readFile(join(dir, "report.html"), "utf8");
    expect(html).toContain('src="./ac1.png"');
    expect(html).toContain('<video controls preload="metadata" src="./ac2.mp4">');
  });
});

describe("report.html", () => {
  it("escapes every untrusted value, ships a strict CSP and no scripts or remote resources", () => {
    const evil = `<script>alert(1)</script>"' onload=x`;
    const html = renderEvidenceReport(
      [{ id: "AC-1", text: evil }],
      { evidenceId: "ev-1", files: [{ file: "a.png", sha256: "b".repeat(64), acs: ["AC-1"], capturedAt: "2026-12-13T00:00:00Z" }, { file: "../x.png", sha256: "c".repeat(64), acs: [], capturedAt: "t" }] },
      { evidenceId: "ev-1", outcome: "defect", validatedAt: "t", media: ["a.png", "../x.png"], results: [
        { ac: "AC-1", status: "fail", file: "a.png", reason: evil },
        { ac: "AC-2", status: "inconclusive", file: "unlisted.png", reason: "r" },
      ] },
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain(evil);
    expect(html).toContain(escapeHtml(evil));
    expect(html).toContain(`content="${REPORT_CSP}"`);
    expect(REPORT_CSP).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("x.png"); // a non-conforming manifest name is never linked
    expect(html).toContain('href="./a.png"');
    expect(html).not.toContain("unlisted.png"); // only validated media is ever linked
  });
});

describe("epic ledger", () => {
  it("builds deterministic dedupe keys and markers, and finds them in tracker text", () => {
    const key = dedupeKey(EPIC, "AC-2", "1385@abc123");
    expect(key).toBe("Bean:1385:AC-2:1385@abc123");
    expect(findDedupeKeys(`Bug body\n${dedupeMarker(key)}\nmore`)).toEqual([key]);
    expect(() => dedupeKey(EPIC, "AC-2", "a:b")).toThrow();
    expect(() => dedupeKey({ project: "ScenK/Bean", epic: "1" }, "AC-1", "f")).toThrow();
    expect(() => epicLedgerFile(root, { project: "..", epic: "1" })).toThrow();
  });

  it("counts each repair round once across retries and caps new fingerprints (default 3)", async () => {
    expect(await beginLoopbackRound(root, EPIC, "f1")).toEqual({ status: "started", round: 1, cap: 3 });
    expect(await beginLoopbackRound(root, EPIC, "f1")).toEqual({ status: "resumed", round: 1, cap: 3 });
    expect((await beginLoopbackRound(root, EPIC, "f2")).status).toBe("started");
    await recordVerified(root, EPIC, "f2"); // a verified run never resets the count
    expect((await beginLoopbackRound(root, EPIC, "f3")).status).toBe("started");
    expect(await beginLoopbackRound(root, EPIC, "f4")).toEqual({ status: "capped", rounds: 3, cap: 3 });
    expect((await beginLoopbackRound(root, EPIC, "f3")).status).toBe("resumed");
    expect(await mode(epicLedgerFile(root, EPIC))).toBe(0o600);
    expect(await mode(join(root, ".epics"))).toBe(0o700);
    expect((await loadEpicLedger(root, EPIC)).lastVerifiedFingerprint).toBe("f2");
  });

  it("treats a completed round as terminal and refuses new defects against it", async () => {
    await beginLoopbackRound(root, EPIC, "f1", { cap: 1 });
    const ev = await allocateEvidence(root);
    await recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: ev.id });
    await completeLoopbackRound(root, EPIC, "f1");
    expect(await beginLoopbackRound(root, EPIC, "f1", { cap: 1 })).toEqual({ status: "completed", round: 1, cap: 1 });
    await expect(recordDefect(root, EPIC, { ac: "AC-9", fingerprint: "f1", evidenceId: ev.id })).rejects.toThrow(/already completed/);
    expect((await recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: ev.id })).created).toBe(false);
  });

  it("rejects invalid caps and retention ages", async () => {
    await expect(beginLoopbackRound(root, EPIC, "f1", { cap: Number.NaN })).rejects.toThrow(/cap/);
    await expect(beginLoopbackRound(root, EPIC, "f1", { cap: -1 })).rejects.toThrow(/cap/);
    await expect(pruneEvidence(root, Number.NaN)).rejects.toThrow(/maxAgeMs/);
  });

  it("refuses to pin evidence that no longer exists", async () => {
    await beginLoopbackRound(root, EPIC, "f1");
    await expect(recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: "ev-gone" })).rejects.toThrow(/no evidence/);
  });

  it("enforces the cap atomically under concurrent claims", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => beginLoopbackRound(root, EPIC, `f${i}`)));
    expect(results.filter((r) => r.status === "started")).toHaveLength(3);
    expect((await loadEpicLedger(root, EPIC)).rounds).toHaveLength(3);
  });

  it("reconciles a partially completed round idempotently", async () => {
    await beginLoopbackRound(root, EPIC, "f1");
    await mkdir(join(root, "ev-1"));
    expect(await recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: "ev-1" })).toEqual({ key: "Bean:1385:AC-1:f1", created: true });
    // crash here; the retry resumes the same round and re-records without duplicating
    expect((await beginLoopbackRound(root, EPIC, "f1")).status).toBe("resumed");
    expect(await recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: "ev-1", ref: "#42" })).toEqual({ key: "Bean:1385:AC-1:f1", created: false });
    await recordDefect(root, EPIC, { ac: "AC-2", fingerprint: "f1", evidenceId: "ev-1" });
    await completeLoopbackRound(root, EPIC, "f1");
    const ledger = await loadEpicLedger(root, EPIC);
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.rounds[0]!.completedAt).toBeDefined();
    expect(Object.keys(ledger.defects)).toHaveLength(2);
    expect(ledger.defects["Bean:1385:AC-1:f1"]).toMatchObject({ ref: "#42", round: 1, state: "open" });
    await expect(recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f9", evidenceId: "ev-1" })).rejects.toThrow(/begin a loopback round/);
  });

  it("refuses a ledger that belongs to another epic with the same file name", async () => {
    await beginLoopbackRound(root, { project: "a-b", epic: "c" }, "f1");
    await expect(loadEpicLedger(root, { project: "a", epic: "b-c" })).rejects.toThrow(/another epic/);
  });
});

describe("pruneEvidence", () => {
  it("prunes old evidence but keeps dirs pinned by an open defect, recent dirs and the ledger", async () => {
    const old = new Date("2026-01-01T00:00:00Z");
    const pinned = await allocateEvidence(root);
    const stale = await allocateEvidence(root);
    const fresh = await allocateEvidence(root);
    for (const d of [pinned.dir, stale.dir]) await utimes(d, old, old);
    await beginLoopbackRound(root, EPIC, "f1");
    const { key } = await recordDefect(root, EPIC, { ac: "AC-1", fingerprint: "f1", evidenceId: pinned.id });
    await mkdir(join(root, "not an id"));
    await writeFile(join(root, ".trash-personal.txt"), "keep me");
    const day = 24 * 60 * 60_000;
    expect(await pruneEvidence(root, 30 * day)).toEqual([stale.id]);
    await closeDefect(root, EPIC, key);
    expect(await pruneEvidence(root, 30 * day)).toEqual([pinned.id]);
    expect(await resolveEvidence(root, fresh.id)).toBe(fresh.dir);
    expect((await loadEpicLedger(root, EPIC)).rounds).toHaveLength(1);
    expect(await readFile(join(root, ".trash-personal.txt"), "utf8")).toBe("keep me");
  });

  it("refuses to prune when a ledger is unreadable", async () => {
    const ev = await allocateEvidence(root);
    await utimes(ev.dir, new Date(0), new Date(0));
    await mkdir(join(root, ".epics"), { recursive: true });
    await writeFile(join(root, ".epics", "x-y.json"), "{oops");
    await expect(pruneEvidence(root, 0)).rejects.toThrow();
    expect(await resolveEvidence(root, ev.id)).toBe(ev.dir);
  });
});

describe("withFileLock failAfterMs", () => {
  it("never breaks a held lock, however old: it fails visibly and leaves the lock in place", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bean-ev-lock-"));
    const file = join(dir, "store");
    await writeFile(`${file}.lock`, "");
    await utimes(`${file}.lock`, new Date(0), new Date(0));
    let ran = false;
    await expect(withFileLock(file, async () => { ran = true; }, { failAfterMs: 50 })).rejects.toThrow(/still held/);
    expect(ran).toBe(false);
    expect((await stat(`${file}.lock`)).isFile()).toBe(true);
  });
});
