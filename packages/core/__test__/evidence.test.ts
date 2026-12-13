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
  await writeFile(join(ev.dir, "ac1.png"), "png-1");
  await writeFile(join(ev.dir, "ac2.mp4"), "mp4-2");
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
  });

  it("refuses to record a symlinked capture", async () => {
    const ev = await allocateEvidence(root);
    const secret = join(await mkdtemp(join(tmpdir(), "bean-ev-out-")), "secret.png");
    await writeFile(secret, "x");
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
  });

  it("downgrades uncited, unlisted, wrong-AC, changed and symlinked evidence — for PASS and FAIL alike", async () => {
    const { dir } = await seeded();
    const reasons = async (raw: string): Promise<string[]> => (await validateVerdict(dir, raw)).results.map((r) => r.reason);
    expect(await reasons("AC-1 | PASS | - | trust me\nAC-2 | FAIL | other.png | broken")).toEqual([
      "PASS cites no manifest-listed evidence", "FAIL cites no manifest-listed evidence",
    ]);
    expect((await reasons("AC-1 | PASS | ac2.mp4 | ok\nAC-2 | PASS | ac2.mp4 | ok"))[0]).toMatch(/not captured for AC-1/);
    await writeFile(join(dir, "ac1.png"), "tampered");
    expect((await reasons("AC-1 | FAIL | ac1.png | broken\nAC-2 | PASS | ac2.mp4 | ok"))[0]).toMatch(/changed/);
    const outside = join(await mkdtemp(join(tmpdir(), "bean-ev-out-")), "x.mp4");
    await writeFile(outside, "mp4-2");
    await rm(join(dir, "ac2.mp4"));
    await symlink(outside, join(dir, "ac2.mp4"));
    const v = await validateVerdict(dir, "AC-1 | PASS | ac1.png | ok\nAC-2 | FAIL | ac2.mp4 | broken");
    expect(v.results[1]).toMatchObject({ status: "inconclusive" });
    expect(v.outcome).toBe("inconclusive");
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
      { evidenceId: "ev-1", outcome: "defect", validatedAt: "t", results: [{ ac: "AC-1", status: "fail", file: "a.png", reason: evil }] },
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain(evil);
    expect(html).toContain(escapeHtml(evil));
    expect(html).toContain(`content="${REPORT_CSP}"`);
    expect(REPORT_CSP).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("x.png"); // a non-conforming manifest name is never linked
    expect(html).toContain('href="./a.png"');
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

  it("enforces the cap atomically under concurrent claims", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => beginLoopbackRound(root, EPIC, `f${i}`)));
    expect(results.filter((r) => r.status === "started")).toHaveLength(3);
    expect((await loadEpicLedger(root, EPIC)).rounds).toHaveLength(3);
  });

  it("reconciles a partially completed round idempotently", async () => {
    await beginLoopbackRound(root, EPIC, "f1");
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
    const day = 24 * 60 * 60_000;
    expect(await pruneEvidence(root, 30 * day)).toEqual([stale.id]);
    await closeDefect(root, EPIC, key);
    expect(await pruneEvidence(root, 30 * day)).toEqual([pinned.id]);
    expect(await resolveEvidence(root, fresh.id)).toBe(fresh.dir);
    expect((await loadEpicLedger(root, EPIC)).rounds).toHaveLength(1);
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
