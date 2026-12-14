import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_IMAGE_MAX_BYTES, agentImages, fileLinkPaths } from "../src/agent-images.js";

const ID = "019a6b1e-7c3d-7f00-9a1b-2c3d4e5f6a7b";
const SINCE = 1_800_000_000_000;

let home: string;
let codexDir: string;
let agyDir: string;
const homedir = (): string => home;

/** A file with mtime `atMs` (default: after SINCE). */
function file(path: string, atMs = SINCE + 1000, bytes = 4): string {
  writeFileSync(path, "x".repeat(bytes));
  utimesSync(path, atMs / 1000, atMs / 1000);
  return path;
}

const codex = (sinceMs = SINCE, sessionId = ID): string[] =>
  agentImages({ cli: "codex", sessionId, sinceMs, env: {} }, { homedir });
const agy = (reply: string, sessionId = ID): string[] => agentImages({ cli: "agy", sessionId, reply, sinceMs: SINCE }, { homedir });

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "agent-images-")));
  codexDir = join(home, ".codex", "generated_images", ID);
  agyDir = join(home, ".gemini", "antigravity-cli", "brain", ID);
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });
});

describe("agentImages — codex", () => {
  it("keeps image files modified since the spawn, oldest first", () => {
    file(join(codexDir, "old.png"), SINCE - 1);
    const b = file(join(codexDir, "b.png"), SINCE + 2000);
    const a = file(join(codexDir, "a.webp"), SINCE);
    file(join(codexDir, "notes.txt"));
    expect(codex()).toEqual([a, b]);
  });

  it("reads CODEX_HOME from the spawn env", () => {
    const alt = join(home, "alt");
    mkdirSync(join(alt, "generated_images", ID), { recursive: true });
    const p = file(join(alt, "generated_images", ID, "x.jpg"));
    expect(agentImages({ cli: "codex", sessionId: ID, sinceMs: SINCE, env: { CODEX_HOME: alt } }, { homedir })).toEqual([p]);
  });

  it("rejects a non-UUID session id and a missing session dir", () => {
    file(join(codexDir, "a.png"));
    expect(codex(SINCE, "../" + ID)).toEqual([]);
    expect(codex(SINCE, "not-a-uuid")).toEqual([]);
    expect(codex(SINCE, "11111111-2222-3333-4444-555555555555")).toEqual([]);
  });

  it("refuses a session dir symlinked outside the root", () => {
    const outside = mkdtempSync(join(tmpdir(), "agent-images-out-"));
    file(join(outside, "a.png"));
    const other = "22222222-2222-3333-4444-555555555555";
    symlinkSync(outside, join(home, ".codex", "generated_images", other));
    expect(codex(SINCE, other)).toEqual([]);
  });

  it("refuses a session dir symlinked to another session under the same root", () => {
    const sibling = "33333333-2222-3333-4444-555555555555";
    mkdirSync(join(home, ".codex", "generated_images", sibling));
    file(join(home, ".codex", "generated_images", sibling, "theirs.png"));
    const mine = "44444444-2222-3333-4444-555555555555";
    symlinkSync(join(home, ".codex", "generated_images", sibling), join(home, ".codex", "generated_images", mine));
    expect(codex(SINCE, mine)).toEqual([]);
    expect(codex(SINCE, sibling)).toHaveLength(1);
  });

  it("drops a symlinked file pointing outside the session dir, a directory, an oversized file", () => {
    const outside = file(join(home, "secret.png"));
    symlinkSync(outside, join(codexDir, "link.png"));
    mkdirSync(join(codexDir, "dir.png"));
    const big = file(join(codexDir, "big.png"));
    truncateSync(big, AGENT_IMAGE_MAX_BYTES + 1);
    utimesSync(big, (SINCE + 1000) / 1000, (SINCE + 1000) / 1000);
    const max = file(join(codexDir, "max.png"));
    truncateSync(max, AGENT_IMAGE_MAX_BYTES);
    utimesSync(max, (SINCE + 1000) / 1000, (SINCE + 1000) / 1000);
    expect(codex()).toEqual([max]);
  });

  it("returns at most 4", () => {
    for (let i = 0; i < 6; i++) file(join(codexDir, `${i}.png`), SINCE + i);
    expect(codex()).toEqual([0, 1, 2, 3].map((i) => join(codexDir, `${i}.png`)));
  });

  it("returns [] for claude and opencode", () => {
    file(join(codexDir, "a.png"));
    for (const cli of ["claude", "opencode"] as const) {
      expect(agentImages({ cli, sessionId: ID, sinceMs: SINCE, env: {} }, { homedir })).toEqual([]);
    }
  });

  it("returns [] when fs throws", () => {
    const fs = { realpathSync: () => { throw new Error("boom"); }, readdirSync: () => [], statSync: () => { throw new Error("boom"); } };
    expect(agentImages({ cli: "codex", sessionId: ID, sinceMs: 0, env: {} }, { homedir, fs: fs as never })).toEqual([]);
  });
});

describe("agentImages — agy", () => {
  it("takes local file: links in the reply, deduped, in reply order", () => {
    const a = file(join(agyDir, "a b.png"), 0); // agy links are not mtime-filtered
    const b = file(join(agyDir, "b.jpeg"));
    const reply = `Here: ![a](file://${a.replaceAll(" ", "%20")}) and file://localhost${b}. Again file:${b}`;
    expect(agy(reply)).toEqual([a, b]);
  });

  it("drops remote, outside-root, non-image and malformed links", () => {
    const ok = file(join(agyDir, "ok.png"));
    const outside = file(join(home, "out.png"));
    file(join(agyDir, "t.txt"));
    const reply = [
      `file://evil.host${ok}`,
      `file://${outside}`,
      `file://${agyDir}/t.txt`,
      `file://${agyDir}/%E0%A4%A.png`,
      `file://${agyDir}/x%0A.png`,
      `file://${agyDir}/../../../../out.png`,
      `file://${ok}`,
    ].join("\n");
    expect(agy(reply)).toEqual([ok]);
  });

  it("caps at 4", () => {
    const paths = [0, 1, 2, 3, 4].map((i) => file(join(agyDir, `${i}.png`)));
    expect(agy(paths.map((p) => `file://${p}`).join(" "))).toEqual(paths.slice(0, 4));
  });
});

describe("fileLinkPaths", () => {
  it("parses the three local forms and strips query, fragment and trailing punctuation", () => {
    expect(fileLinkPaths("file:///a/b.png, file://LOCALHOST/c.png file:/d.png?x=1#y.")).toEqual(["/a/b.png", "/c.png", "/d.png"]);
  });

  it("rejects remote authorities, relative paths, bad encoding and control characters", () => {
    expect(fileLinkPaths("file://host/a.png file:a.png file:///%ZZ.png file:///a%00.png file://x")).toEqual([]);
  });

  it("ignores a file: scheme embedded in another URL or word", () => {
    expect(fileLinkPaths("https://example.org/file:///a.png xfile:///b.png (file:///c.png)")).toEqual(["/c.png"]);
  });

  it("stays fast on long punctuation runs and many rejected links", () => {
    const reply = `file:///a${".".repeat(4000)}x `.repeat(32) + "file://host/b.png ".repeat(10_000);
    const t = performance.now();
    fileLinkPaths(reply);
    expect(performance.now() - t).toBeLessThan(100);
  });
});
