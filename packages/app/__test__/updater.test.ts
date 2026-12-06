import { describe, expect, test, vi } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  fetchLatestRelease, downloadAsset, extractAndSign, currentAppBundlePath, installAndRelaunch, checkAndDownloadUpdate,
  stageWindowsUpdate, installWindowsUpdate, cleanupStagedUpdate, cleanupStaleUpdates, ASSET_MAX_BYTES, SIG_MAX_BYTES,
} from "../src/updater.js";

function fakeResponse(body: unknown, ok = true, status = 200): Response {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
  return new Response(ok ? bytes : null, { status: ok ? status : status });
}

function keypair() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

describe("fetchLatestRelease", () => {
  test("maps the GitHub API response to camelCase asset fields", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({
      tag_name: "v0.8.13",
      body: "notes",
      assets: [{ name: "Bean-0.8.13-arm64-mac.zip", browser_download_url: "https://x/zip" }],
    }));
    const release = await fetchLatestRelease(fetchImpl as unknown as typeof fetch);
    expect(release).toEqual({
      tagName: "v0.8.13",
      body: "notes",
      assets: [{ name: "Bean-0.8.13-arm64-mac.zip", browserDownloadUrl: "https://x/zip" }],
    });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.github.com/repos/ScenK/Bean/releases/latest", { signal: expect.any(AbortSignal) });
  });

  test("throws when the GitHub API responds with a non-OK status", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({}, false, 503));
    await expect(fetchLatestRelease(fetchImpl as unknown as typeof fetch)).rejects.toThrow("GitHub API returned 503");
  });

  test("refuses release metadata over 1 MB", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse("x".repeat(1024 * 1024 + 1)));
    await expect(fetchLatestRelease(fetchImpl as unknown as typeof fetch)).rejects.toThrow("larger than 1048576 bytes");
  });
});

describe("downloadAsset", () => {
  test("returns the response body as a Buffer", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(new TextEncoder().encode("zip-bytes")));
    const buf = await downloadAsset("https://x/zip", 100, fetchImpl as unknown as typeof fetch);
    expect(buf.toString("utf8")).toBe("zip-bytes");
  });

  test("throws when the download responds with a non-OK status", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({}, false, 404));
    await expect(downloadAsset("https://x/zip", 100, fetchImpl as unknown as typeof fetch)).rejects.toThrow("Download failed (404)");
  });

  test("stops reading a streamed body past the byte cap", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(4)); },
    });
    const fetchImpl = vi.fn(async () => new Response(stream));
    await expect(downloadAsset("https://x/sig", 10, fetchImpl as unknown as typeof fetch)).rejects.toThrow("larger than 10 bytes");
    expect(pulls).toBeLessThan(10);
  });

  test("refuses a declared Content-Length over the cap without reading", async () => {
    const fetchImpl = vi.fn(async () => new Response("abc", { headers: { "content-length": "999" } }));
    await expect(downloadAsset("https://x/sig", 10, fetchImpl as unknown as typeof fetch)).rejects.toThrow("larger than 10 bytes");
  });

  test("refuses a non-HTTPS URL before fetching", async () => {
    const fetchImpl = vi.fn();
    await expect(downloadAsset("http://x/zip", 10, fetchImpl as unknown as typeof fetch)).rejects.toThrow("non-HTTPS");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("extractAndSign", () => {
  const ditto = { cmd: "ditto", args: ["-x", "-k", "/tmp/bean-update-xyz/Bean-update.zip", "/tmp/bean-update-xyz"] };
  const verify = { cmd: "codesign", args: ["--verify", "--deep", "--strict", "/tmp/bean-update-xyz/Bean.app"] };
  const adHoc = { cmd: "codesign", args: ["--force", "--deep", "--sign", "-", "/tmp/bean-update-xyz/Bean.app"] };

  test("writes the zip, ditto-extracts it, keeps a signature that verifies, and returns the Bean.app path", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const written: { path: string; data: Buffer }[] = [];
    const appPath = await extractAndSign(Buffer.from("zip-bytes"), {
      mkdtemp: async () => "/tmp/bean-update-xyz",
      writeFile: async (path, data) => { written.push({ path, data }); },
      runCodesignAndDitto: async (cmd, args) => { calls.push({ cmd, args }); },
    });
    expect(appPath).toBe("/tmp/bean-update-xyz/Bean.app");
    expect(written).toEqual([{ path: "/tmp/bean-update-xyz/Bean-update.zip", data: Buffer.from("zip-bytes") }]);
    // No re-sign: replacing the release's stable signature resets the user's privacy grants.
    expect(calls).toEqual([ditto, verify]);
  });

  test("ad-hoc re-signs only a bundle whose signature fails verification", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    await extractAndSign(Buffer.from("zip-bytes"), {
      mkdtemp: async () => "/tmp/bean-update-xyz",
      writeFile: async () => {},
      runCodesignAndDitto: async (cmd, args) => {
        calls.push({ cmd, args });
        if (args[0] === "--verify") throw new Error("code object is not signed at all");
      },
    });
    expect(calls).toEqual([ditto, verify, adHoc]);
  });
});

describe("currentAppBundlePath", () => {
  test("walks up from the executable path to the .app bundle root", () => {
    expect(currentAppBundlePath("/Applications/Bean.app/Contents/MacOS/Bean")).toBe("/Applications/Bean.app");
  });
});

describe("installAndRelaunch", () => {
  // Real fs.rename throws ENOENT renaming a path that doesn't exist — simulate that for the
  // very first rename call (the pre-clear of a leftover Bean.app.old) so tests default to "no
  // leftover from a previous install". Only the first call is checked: a later rename FROM
  // Bean.app.old is the legitimate backup/restore step, by which point it genuinely exists.
  function noLeftoverRename(push: (from: string, to: string) => void) {
    let checkedPreClear = false;
    return vi.fn(async (from: string, to: string) => {
      if (!checkedPreClear) {
        checkedPreClear = true;
        if (from === "/Applications/Bean.app.old") {
          const err = new Error("no such file") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
      }
      push(from, to);
    });
  }

  function harness() {
    const renamed: [string, string][] = [];
    const copied: [string, string][] = [];
    const removed: string[] = [];
    let relaunched = false;
    let exited = false;
    const deps = {
      currentAppPath: "/Applications/Bean.app",
      rename: noLeftoverRename((from, to) => renamed.push([from, to])),
      copyRecursive: vi.fn(async (from: string, to: string) => { copied.push([from, to]); }),
      rm: vi.fn(async (p: string) => { removed.push(p); }),
      relaunch: () => { relaunched = true; },
      exit: () => { exited = true; },
    };
    return { deps, renamed, copied, removed, relaunched: () => relaunched, exited: () => exited };
  }

  test("renames the current bundle aside, the new one into place, cleans up, then relaunches", async () => {
    const h = harness();
    await installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps);
    expect(h.renamed).toEqual([
      ["/Applications/Bean.app", "/Applications/Bean.app.old"],
      ["/tmp/bean-update-xyz/Bean.app", "/Applications/Bean.app"],
    ]);
    // No leftover .old to pre-clear here — just the post-swap backup + temp-dir removal.
    expect(h.removed).toEqual([
      "/Applications/Bean.app.old",
      "/tmp/bean-update-xyz",
    ]);
    expect(h.copied).toEqual([]);
    expect(h.relaunched()).toBe(true);
    expect(h.exited()).toBe(true);
  });

  test("removes the whole temp parent directory (not just the backup) after a direct-rename swap", async () => {
    const h = harness();
    await installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps);
    expect(h.removed).toContain("/tmp/bean-update-xyz");
  });

  test("clears a leftover .old backup before renaming the current bundle aside", async () => {
    // Renaming the leftover aside (not deleting it in place) is what fixes ENOTEMPTY when a
    // previous install left a non-empty, partially-permission-locked .old behind — a plain
    // recursive delete can itself fail deep inside such a leftover, silently leaving the
    // destination occupied. Simulate a leftover existing: rename never throws here.
    const h = harness();
    h.deps.rename = vi.fn(async (from: string, to: string) => { h.renamed.push([from, to]); });
    await installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps);
    expect(h.renamed[0]?.[0]).toBe("/Applications/Bean.app.old");
    expect(h.renamed[0]?.[1]).toMatch(/^\/Applications\/Bean\.app\.old\.stale-/);
    // The displaced stale copy is then deleted best-effort.
    expect(h.removed).toContain(h.renamed[0]?.[1]);
    expect(h.renamed[1]).toEqual(["/Applications/Bean.app", "/Applications/Bean.app.old"]);
  });

  test("falls back to a recursive copy on a cross-device rename (EXDEV)", async () => {
    const h = harness();
    h.deps.rename = noLeftoverRename((from, to) => {
      if (from === "/tmp/bean-update-xyz/Bean.app") {
        const err = new Error("cross-device") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      }
      h.renamed.push([from, to]);
    });
    await installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps);
    expect(h.copied).toEqual([["/tmp/bean-update-xyz/Bean.app", "/Applications/Bean.app"]]);
    expect(h.removed).toEqual([
      "/Applications/Bean.app.old",
      "/tmp/bean-update-xyz",
    ]);
    expect(h.relaunched()).toBe(true);
  });

  test("rolls back and rethrows when swapping the new bundle into place fails", async () => {
    const h = harness();
    h.deps.rename = noLeftoverRename((from, to) => {
      if (from === "/tmp/bean-update-xyz/Bean.app") throw new Error("disk full");
      h.renamed.push([from, to]);
    });
    await expect(installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps)).rejects.toThrow("disk full");
    expect(h.renamed).toEqual([
      ["/Applications/Bean.app", "/Applications/Bean.app.old"],
      ["/Applications/Bean.app.old", "/Applications/Bean.app"],
    ]);
    // No leftover .old, and the swap failed before reaching post-success cleanup.
    expect(h.removed).toEqual([]);
    expect(h.relaunched()).toBe(false);
    expect(h.exited()).toBe(false);
  });

  test("cleans up a partial copy before rolling back when the recursive copy itself fails (EXDEV)", async () => {
    const sequence: string[] = [];
    let relaunched = false;
    let exited = false;
    const deps = {
      currentAppPath: "/Applications/Bean.app",
      rename: noLeftoverRename((from, to) => {
        if (from === "/tmp/bean-update-xyz/Bean.app") {
          const err = new Error("cross-device") as NodeJS.ErrnoException;
          err.code = "EXDEV";
          throw err;
        }
        sequence.push(`rename:${from}->${to}`);
      }),
      copyRecursive: vi.fn(async () => { throw new Error("copy failed"); }),
      rm: vi.fn(async (p: string) => { sequence.push(`rm:${p}`); }),
      relaunch: () => { relaunched = true; },
      exit: () => { exited = true; },
    };

    await expect(installAndRelaunch("/tmp/bean-update-xyz/Bean.app", deps)).rejects.toThrow("copy failed");

    // The copy error must be rethrown as-is (not masked), and currentAppPath must be
    // cleared BEFORE the rollback rename, so the rollback can't collide with a partial copy.
    expect(sequence).toEqual([
      "rename:/Applications/Bean.app->/Applications/Bean.app.old",
      "rm:/Applications/Bean.app",
      "rename:/Applications/Bean.app.old->/Applications/Bean.app",
    ]);
    expect(relaunched).toBe(false);
    expect(exited).toBe(false);
  });

  test("does not roll back a successful EXDEV copy even if temp-dir cleanup fails", async () => {
    const h = harness();
    h.deps.rename = noLeftoverRename((from, to) => {
      if (from === "/tmp/bean-update-xyz/Bean.app") {
        const err = new Error("cross-device") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      }
      h.renamed.push([from, to]);
    });
    h.deps.rm = vi.fn(async (p: string) => {
      if (p === "/tmp/bean-update-xyz") throw new Error("cleanup failed");
      h.removed.push(p);
    });

    await expect(installAndRelaunch("/tmp/bean-update-xyz/Bean.app", h.deps)).resolves.toBeUndefined();

    expect(h.copied).toEqual([["/tmp/bean-update-xyz/Bean.app", "/Applications/Bean.app"]]);
    expect(h.renamed).toEqual([
      ["/Applications/Bean.app", "/Applications/Bean.app.old"],
    ]);
    // No leftover .old to pre-clear; post-swap removal of the backup; temp-dir cleanup
    // failure is swallowed.
    expect(h.removed).toEqual(["/Applications/Bean.app.old"]);
    expect(h.relaunched()).toBe(true);
    expect(h.exited()).toBe(true);
  });
});

describe("checkAndDownloadUpdate", () => {
  test("returns up-to-date without downloading anything when no newer release exists", async () => {
    const download = vi.fn();
    const outcome = await checkAndDownloadUpdate("9.9.9", {
      target: "darwin",
      fetchRelease: async () => ({ tagName: "v0.1.0", body: "", assets: [] }),
      downloadAsset: download,
    });
    expect(outcome).toEqual({ result: { status: "up-to-date" } });
    expect(download).not.toHaveBeenCalled();
  });

  test("downloads, verifies, and extracts when a correctly signed newer release exists", async () => {
    const { publicKey, privateKey } = keypair();
    const zipBytes = Buffer.from("zip-bytes");
    const signature = cryptoSign(null, zipBytes, privateKey).toString("base64");
    const extract = vi.fn(async () => "/tmp/bean-update-xyz/Bean.app");

    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "darwin",
      fetchRelease: async () => ({
        tagName: "v0.8.13",
        body: "notes",
        assets: [
          { name: "Bean-0.8.13-arm64-mac.zip", browserDownloadUrl: "https://x/zip" },
          { name: "Bean-0.8.13-arm64-mac.zip.sig", browserDownloadUrl: "https://x/sig" },
        ],
      }),
      downloadAsset: async (url) => (url === "https://x/zip" ? zipBytes : Buffer.from(signature, "utf8")),
      prepare: extract,
      publicKeyPem: publicKey,
    });

    expect(outcome.result).toEqual({
      status: "available", version: "0.8.13", notes: "notes",
      assetUrl: "https://x/zip", sigUrl: "https://x/sig",
    });
    expect(outcome.stagedUpdatePath).toBe("/tmp/bean-update-xyz/Bean.app");
    expect(extract).toHaveBeenCalledWith(zipBytes, signature);
  });

  test("errors without extracting when the signature doesn't match", async () => {
    const { privateKey } = keypair();
    const { publicKey: unrelatedPublicKey } = keypair();
    const zipBytes = Buffer.from("zip-bytes");
    const signature = cryptoSign(null, zipBytes, privateKey).toString("base64");
    const extract = vi.fn();

    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "darwin",
      fetchRelease: async () => ({
        tagName: "v0.8.13",
        body: "notes",
        assets: [
          { name: "Bean-0.8.13-arm64-mac.zip", browserDownloadUrl: "https://x/zip" },
          { name: "Bean-0.8.13-arm64-mac.zip.sig", browserDownloadUrl: "https://x/sig" },
        ],
      }),
      downloadAsset: async (url) => (url === "https://x/zip" ? zipBytes : Buffer.from(signature, "utf8")),
      prepare: extract,
      publicKeyPem: unrelatedPublicKey,
    });

    expect(outcome.result).toEqual({
      status: "error",
      message: "Update signature verification failed — this release may be corrupted or tampered with.",
    });
    expect(extract).not.toHaveBeenCalled();
  });

  test("surfaces a network error from fetchRelease without throwing", async () => {
    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "darwin",
      fetchRelease: async () => { throw new Error("ENOTFOUND"); },
    });
    expect(outcome).toEqual({ result: { status: "error", message: "Couldn't reach GitHub: ENOTFOUND" } });
  });

  test("surfaces a download error without throwing", async () => {
    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "darwin",
      fetchRelease: async () => ({
        tagName: "v0.8.13",
        body: "",
        assets: [
          { name: "Bean-0.8.13-arm64-mac.zip", browserDownloadUrl: "https://x/zip" },
          { name: "Bean-0.8.13-arm64-mac.zip.sig", browserDownloadUrl: "https://x/sig" },
        ],
      }),
      downloadAsset: async () => { throw new Error("ECONNRESET"); },
    });
    expect(outcome).toEqual({ result: { status: "error", message: "Download failed: ECONNRESET" } });
  });
});

describe("checkAndDownloadUpdate on win32", () => {
  const winRelease = {
    tagName: "v0.8.13",
    body: "notes",
    assets: [
      { name: "Bean-0.8.13-arm64-mac.zip", browserDownloadUrl: "https://x/zip" },
      { name: "Bean-0.8.13-arm64-mac.zip.sig", browserDownloadUrl: "https://x/zip-sig" },
      { name: "Bean.Setup.0.8.13.exe", browserDownloadUrl: "https://x/exe" },
      { name: "Bean.Setup.0.8.13.exe.sig", browserDownloadUrl: "https://x/exe-sig" },
    ],
  };

  test("downloads the installer + sig under their caps, verifies, and stages with the signature", async () => {
    const { publicKey, privateKey } = keypair();
    const exe = Buffer.from("exe-bytes");
    const signature = cryptoSign(null, exe, privateKey).toString("base64");
    const downloads: [string, number][] = [];
    const prepare = vi.fn(async () => "/u/updates/abc/Bean-Setup.exe");
    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "win32",
      fetchRelease: async () => winRelease,
      downloadAsset: async (url, max) => { downloads.push([url, max]); return url === "https://x/exe" ? exe : Buffer.from(`${signature}\n`); },
      prepare,
      publicKeyPem: publicKey,
    });
    expect(outcome.stagedUpdatePath).toBe("/u/updates/abc/Bean-Setup.exe");
    expect(downloads).toEqual([["https://x/exe", ASSET_MAX_BYTES], ["https://x/exe-sig", SIG_MAX_BYTES]]);
    expect(prepare).toHaveBeenCalledWith(exe, signature);
  });

  test("never stages an installer whose signature doesn't verify", async () => {
    const { publicKey } = keypair();
    const prepare = vi.fn();
    const outcome = await checkAndDownloadUpdate("0.8.12", {
      target: "win32",
      fetchRelease: async () => winRelease,
      downloadAsset: async () => Buffer.from("bogus"),
      prepare,
      publicKeyPem: publicKey,
    });
    expect(outcome.result.status).toBe("error");
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("stageWindowsUpdate", () => {
  test("writes the installer and its signature under a fresh UUID dir with a fixed name", async () => {
    const dirs: string[] = [];
    const written: [string, string][] = [];
    const deps = {
      updatesDir: "/u/updates",
      mkdir: async (d: string) => { dirs.push(d); },
      writeFile: async (p: string, d: Buffer | string) => { written.push([p, d.toString()]); },
    };
    const first = await stageWindowsUpdate(Buffer.from("exe"), "sig", deps);
    const second = await stageWindowsUpdate(Buffer.from("exe"), "sig", deps);
    expect(first).toMatch(/^\/u\/updates\/[0-9a-f-]{36}\/Bean-Setup\.exe$/);
    expect(second).not.toBe(first);
    expect(dirs[0]).toBe(first.slice(0, -"/Bean-Setup.exe".length));
    expect(written.slice(0, 2)).toEqual([[first, "exe"], [`${first}.sig`, "sig"]]);
  });
});

describe("installWindowsUpdate", () => {
  function harness(opts: { tamper?: boolean; spawnError?: Error } = {}) {
    const { publicKey, privateKey } = keypair();
    const exe = Buffer.from("exe-bytes");
    const signature = cryptoSign(null, exe, privateKey).toString("base64");
    const order: string[] = [];
    const spawnCalls: unknown[][] = [];
    const deps = {
      publicKeyPem: publicKey,
      readFile: async (p: string) => (p.endsWith(".sig") ? Buffer.from(signature) : opts.tamper ? Buffer.from("evil") : exe),
      spawn: (cmd: string, args: string[], options: unknown) => {
        spawnCalls.push([cmd, args, options]);
        order.push("spawn");
        const listeners: Record<string, (arg?: unknown) => void> = {};
        queueMicrotask(() => (opts.spawnError ? listeners.error?.(opts.spawnError) : listeners.spawn?.()));
        return {
          once: (event: string, fn: (arg?: unknown) => void) => { listeners[event] = fn; },
          unref: () => { order.push("unref"); },
        } as never;
      },
      onSpawned: () => { order.push("stopCore"); },
      exit: () => { order.push("exit"); },
    };
    return { deps, order, spawnCalls };
  }

  test("re-verifies, spawns the installer detached with --updated --force-run, then stops the core and exits", async () => {
    const h = harness();
    await installWindowsUpdate("C:\\u\\updates\\abc\\Bean-Setup.exe", h.deps);
    expect(h.spawnCalls).toEqual([["C:\\u\\updates\\abc\\Bean-Setup.exe", ["--updated", "--force-run"], { detached: true, stdio: "ignore", shell: false }]]);
    expect(h.order).toEqual(["spawn", "unref", "stopCore", "exit"]);
  });

  test("refuses a staged installer that no longer matches its signature, before spawning", async () => {
    const h = harness({ tamper: true });
    await expect(installWindowsUpdate("/u/Bean-Setup.exe", h.deps)).rejects.toThrow("failed its signature check");
    expect(h.order).toEqual([]);
  });

  test("a failed spawn throws with Bean still running (no stopCore, no exit)", async () => {
    const h = harness({ spawnError: new Error("EACCES") });
    await expect(installWindowsUpdate("/u/Bean-Setup.exe", h.deps)).rejects.toThrow("EACCES");
    expect(h.order).toEqual(["spawn"]);
  });
});

describe("staged update cleanup", () => {
  test("cleanupStagedUpdate removes the staging dir; cleanupStaleUpdates the whole updates dir; neither throws", async () => {
    const removed: string[] = [];
    await cleanupStagedUpdate("/u/updates/abc/Bean-Setup.exe", { rm: async (p) => { removed.push(p); } });
    await cleanupStaleUpdates("/u/updates", { rm: async (p) => { removed.push(p); throw new Error("EBUSY"); } });
    expect(removed).toEqual(["/u/updates/abc", "/u/updates"]);
  });
});
