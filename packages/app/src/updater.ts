import { app } from "electron";
import { execFile as execFileCb, spawn as spawnCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir as mkdirCb, mkdtemp as mkdtempCb, readFile as readFileCb, writeFile as writeFileCb } from "node:fs/promises";
import * as nodeFsPromises from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  checkForUpdate, verifyUpdateSignature, UPDATE_PUBLIC_KEY_PEM,
  type GithubReleaseInfo, type UpdateCheckResult, type UpdateTarget,
} from "@bean/core";

const execFile = promisify(execFileCb);
const REPO = "ScenK/Bean";

// Electron's main process patches `fs` so `*.asar` paths behave like read-only directories.
// A recursive rm/cp over an app bundle then walks INTO app.asar, fails on its virtual
// entries, and leaves a Bean.app.old skeleton behind (Contents/Resources/app.asar was
// undeletable). `original-fs` is Electron's unpatched fs — use it for every whole-bundle
// operation; fall back to plain node:fs when not running under Electron (unit tests).
function bundleFs(): Pick<typeof nodeFsPromises, "rename" | "rm" | "cp"> {
  try {
    return (createRequire(import.meta.url)("original-fs") as typeof import("node:fs")).promises;
  } catch {
    return nodeFsPromises;
  }
}
const bfs = bundleFs();

const RELEASE_MAX_BYTES = 1024 * 1024;
export const SIG_MAX_BYTES = 4 * 1024;
export const ASSET_MAX_BYTES = 300 * 1024 * 1024;
const RELEASE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

function requireHttps(url: string): void {
  if (new URL(url).protocol !== "https:") throw new Error(`Refusing a non-HTTPS update URL: ${url}`);
}

/** GETs `url` over HTTPS (redirects included) and reads at most `maxBytes` of the body; the
 * timeout covers the body too, so a stalled download can't hang the About window forever. */
async function fetchCapped(url: string, maxBytes: number, timeoutMs: number, fetchImpl: typeof fetch, failure: (status: number) => string): Promise<Buffer> {
  requireHttps(url);
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(failure(res.status));
  if (res.url) requireHttps(res.url);
  const tooBig = `Response from ${url} is larger than ${maxBytes} bytes`;
  if (Number(res.headers.get("content-length")) > maxBytes) throw new Error(tooBig);
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(tooBig);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function fetchLatestRelease(fetchImpl: typeof fetch = fetch): Promise<GithubReleaseInfo> {
  const body = await fetchCapped(`https://api.github.com/repos/${REPO}/releases/latest`, RELEASE_MAX_BYTES, RELEASE_TIMEOUT_MS, fetchImpl,
    (status) => `GitHub API returned ${status}`);
  const json = JSON.parse(body.toString("utf8")) as {
    tag_name: string;
    body: string;
    assets: { name: string; browser_download_url: string }[];
  };
  return {
    tagName: json.tag_name,
    body: json.body,
    assets: json.assets.map((a) => ({ name: a.name, browserDownloadUrl: a.browser_download_url })),
  };
}

export async function downloadAsset(url: string, maxBytes: number, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  return fetchCapped(url, maxBytes, DOWNLOAD_TIMEOUT_MS, fetchImpl, (status) => `Download failed (${status}) for ${url}`);
}

export interface ExtractDeps {
  mkdtemp?: () => Promise<string>;
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  runCodesignAndDitto?: (cmd: string, args: string[]) => Promise<void>;
}

/** Extracts a downloaded update zip and returns the path to the extracted Bean.app inside a
 * fresh temp directory. The release's own signature is kept when it verifies — re-signing would
 * swap a stable self-signed requirement for an ad-hoc cdhash and reset the user's macOS privacy
 * grants on every update (scripts/after-sign.mjs). Only a bundle that fails verification is
 * ad-hoc re-signed, so macOS will still execute it. */
export async function extractAndSign(zipBuffer: Buffer, deps: ExtractDeps = {}): Promise<string> {
  const mkdtemp = deps.mkdtemp ?? (() => mkdtempCb(join(tmpdir(), "bean-update-")));
  const writeFile = deps.writeFile ?? ((p, d) => writeFileCb(p, d));
  const run = deps.runCodesignAndDitto ?? (async (cmd, args) => { await execFile(cmd, args); });

  const dir = await mkdtemp();
  const zipPath = join(dir, "Bean-update.zip");
  await writeFile(zipPath, zipBuffer);
  await run("ditto", ["-x", "-k", zipPath, dir]);
  const appPath = join(dir, "Bean.app");
  try {
    await run("codesign", ["--verify", "--deep", "--strict", appPath]);
  } catch {
    await run("codesign", ["--force", "--deep", "--sign", "-", appPath]);
  }
  return appPath;
}

/** Walks up from the running Electron binary's path to its enclosing .app bundle root
 * (".../Bean.app/Contents/MacOS/Bean" -> ".../Bean.app"). */
export function currentAppBundlePath(execPath: string = app.getPath("exe")): string {
  return dirname(dirname(dirname(execPath)));
}

export interface InstallDeps {
  currentAppPath?: string;
  rename?: (from: string, to: string) => Promise<void>;
  copyRecursive?: (from: string, to: string) => Promise<void>;
  rm?: (path: string) => Promise<void>;
  relaunch?: () => void;
  exit?: () => void;
}

/** Swaps the extracted update bundle into the currently-running app's path — the same
 * rename-dance Sparkle/Squirrel use — then relaunches. Clears any leftover `.old` backup
 * first (avoids ENOTEMPTY on macOS), and rolls back if the swap itself fails so the
 * install path is never left without an app bundle. */
export async function installAndRelaunch(extractedAppPath: string, deps: InstallDeps = {}): Promise<void> {
  const currentAppPath = deps.currentAppPath ?? currentAppBundlePath();
  const rename = deps.rename ?? ((from, to) => bfs.rename(from, to));
  const copyRecursive = deps.copyRecursive ?? ((from, to) => bfs.cp(from, to, { recursive: true }));
  const rm = deps.rm ?? ((p) => bfs.rm(p, { recursive: true, force: true }));
  const relaunch = deps.relaunch ?? (() => app.relaunch());
  const exit = deps.exit ?? (() => app.exit());

  const backupPath = `${currentAppPath}.old`;
  // A leftover .old from a previous install (cleanup failed, or the process died mid-swap)
  // makes rename(current → .old) throw ENOTEMPTY on macOS. A recursive `rm` in place can
  // itself silently fail on a leftover with a permission-restricted file deep inside (needs
  // write access to every descendant) — swallowing that error left the destination still
  // occupied and the rename below threw the same ENOTEMPTY anyway. Renaming the leftover
  // aside first only needs permission on the directory entry itself, so it always frees the
  // destination; the displaced copy is then deleted best-effort since nothing depends on it.
  const staleBackupPath = `${backupPath}.stale-${randomUUID()}`;
  let hadStaleBackup = true;
  try {
    await rename(backupPath, staleBackupPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    hadStaleBackup = false;
  }
  if (hadStaleBackup) await rm(staleBackupPath).catch(() => {});
  await rename(currentAppPath, backupPath);

  try {
    await rename(extractedAppPath, currentAppPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
      // rename() failed before touching currentAppPath — it's still empty/nonexistent,
      // so the restore is always safe.
      await rename(backupPath, currentAppPath);
      throw err;
    }
    try {
      await copyRecursive(extractedAppPath, currentAppPath);
    } catch (copyErr) {
      // The copy may have partially populated currentAppPath — clear it before restoring
      // the backup so the restore-rename can't collide with a non-empty/partial destination.
      await rm(currentAppPath).catch(() => {});
      await rename(backupPath, currentAppPath);
      throw copyErr;
    }
    // Copy succeeded — the swap is done. Everything below is best-effort cleanup and must
    // never roll back an already-successful install.
  }

  await rm(backupPath).catch(() => {});
  await rm(dirname(extractedAppPath)).catch(() => {});
  relaunch();
  exit();
}

export interface CleanupDeps {
  rm?: (path: string) => Promise<void>;
}

/** Best-effort removes the directory a downloaded update was staged in (`extractAndSign`'s temp
 * dir with the extracted app + zip, or `stageWindowsUpdate`'s UUID dir with the installer + sig)
 * — call this when a previously-downloaded, not-yet-installed update is superseded by a newer
 * check, so repeated "Check for Updates" clicks don't silently accumulate orphaned downloads.
 * Never throws. */
export async function cleanupStagedUpdate(stagedUpdatePath: string, deps: CleanupDeps = {}): Promise<void> {
  const rm = deps.rm ?? ((p) => bfs.rm(p, { recursive: true, force: true }));
  await rm(dirname(stagedUpdatePath)).catch(() => {});
}

/** Where Windows installers are staged: user-private (unlike the shared temp dir) and swept at
 * startup, since a running NSIS installer can't delete itself. */
export function windowsUpdatesDir(): string {
  return join(app.getPath("userData"), "updates");
}

/** Startup sweep of every staged Windows installer (the last install's included). Never throws. */
export async function cleanupStaleUpdates(dir: string = windowsUpdatesDir(), deps: CleanupDeps = {}): Promise<void> {
  const rm = deps.rm ?? ((p) => bfs.rm(p, { recursive: true, force: true }));
  await rm(dir).catch(() => {});
}

export interface StageDeps {
  updatesDir?: string;
  mkdir?: (dir: string) => Promise<void>;
  writeFile?: (path: string, data: Buffer | string) => Promise<void>;
}

/** Writes a verified Windows installer (and its signature, re-checked right before launch) into a
 * fresh UUID dir under the updates dir, under a fixed name. Returns the installer's path. */
export async function stageWindowsUpdate(installer: Buffer, signatureBase64: string, deps: StageDeps = {}): Promise<string> {
  const mkdir = deps.mkdir ?? (async (d) => { await mkdirCb(d, { recursive: true }); });
  const writeFile = deps.writeFile ?? ((p, d) => writeFileCb(p, d));
  const dir = join(deps.updatesDir ?? windowsUpdatesDir(), randomUUID());
  await mkdir(dir);
  const exePath = join(dir, "Bean-Setup.exe");
  await writeFile(exePath, installer);
  await writeFile(`${exePath}.sig`, signatureBase64);
  return exePath;
}

interface SpawnedChild {
  once(event: "spawn" | "error", listener: (err?: Error) => void): unknown;
  unref(): void;
}

export interface WindowsInstallDeps {
  readFile?: (path: string) => Promise<Buffer>;
  spawn?: (command: string, args: string[], options: { detached: true; stdio: "ignore"; shell: false }) => SpawnedChild;
  publicKeyPem?: string;
  /** Runs once the installer is running, right before exit — the clean core stop/detach. */
  onSpawned?: () => void;
  exit?: () => void;
}

/** Hands off to a staged NSIS installer: re-verifies its signature, launches it detached with
 * `--updated --force-run` (NSIS waits for Bean.exe to exit, installs with its one-click banner,
 * then relaunches Bean — so no app.relaunch() here), and only once it is running stops the core
 * and exits. A failed check or spawn throws with Bean still running, so About offers Retry. */
export async function installWindowsUpdate(stagedUpdatePath: string, deps: WindowsInstallDeps = {}): Promise<void> {
  const readFile = deps.readFile ?? ((p) => readFileCb(p));
  const spawn = deps.spawn ?? ((cmd, args, opts) => spawnCb(cmd, args, opts));
  const publicKeyPem = deps.publicKeyPem ?? UPDATE_PUBLIC_KEY_PEM;
  const exit = deps.exit ?? (() => app.exit(0));

  const [installer, sig] = await Promise.all([readFile(stagedUpdatePath), readFile(`${stagedUpdatePath}.sig`)]);
  if (!verifyUpdateSignature(installer, sig.toString("utf8").trim(), publicKeyPem)) {
    throw new Error("The downloaded installer failed its signature check — check for updates again.");
  }
  const child = spawn(stagedUpdatePath, ["--updated", "--force-run"], { detached: true, stdio: "ignore", shell: false });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (err) => reject(err));
  });
  child.unref();
  deps.onSpawned?.();
  exit();
}

export interface UpdateCheckOutcome {
  result: UpdateCheckResult;
  stagedUpdatePath?: string;
}

export interface CheckAndDownloadDeps {
  target?: UpdateTarget;
  fetchRelease?: () => Promise<GithubReleaseInfo>;
  downloadAsset?: (url: string, maxBytes: number) => Promise<Buffer>;
  /** Turns the verified asset into an installable path (mac: extract the zip; Windows: stage the
   * installer with its signature). */
  prepare?: (asset: Buffer, signatureBase64: string) => Promise<string>;
  publicKeyPem?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Composes the full manual-update pipeline: fetch the latest release, decide if it's newer,
 * download + verify the asset's signature, and prepare it (mac: extract+sign; Windows: stage the
 * installer) — everything up to (not including) the actual install, which is a separate explicit
 * user confirmation. */
export async function checkAndDownloadUpdate(currentVersion: string, deps: CheckAndDownloadDeps = {}): Promise<UpdateCheckOutcome> {
  const target = deps.target ?? (process.platform === "win32" ? "win32" : "darwin");
  const fetchRelease = deps.fetchRelease ?? fetchLatestRelease;
  const download = deps.downloadAsset ?? downloadAsset;
  const prepare = deps.prepare ?? (target === "win32" ? stageWindowsUpdate : (asset: Buffer) => extractAndSign(asset));
  const publicKeyPem = deps.publicKeyPem ?? UPDATE_PUBLIC_KEY_PEM;

  let release: GithubReleaseInfo;
  try {
    release = await fetchRelease();
  } catch (err) {
    return { result: { status: "error", message: `Couldn't reach GitHub: ${errorMessage(err)}` } };
  }

  const check = checkForUpdate(currentVersion, release, target);
  if (check.status !== "available") return { result: check };

  let assetBuffer: Buffer;
  let sigBuffer: Buffer;
  try {
    [assetBuffer, sigBuffer] = await Promise.all([download(check.assetUrl, ASSET_MAX_BYTES), download(check.sigUrl, SIG_MAX_BYTES)]);
  } catch (err) {
    return { result: { status: "error", message: `Download failed: ${errorMessage(err)}` } };
  }

  const signatureBase64 = sigBuffer.toString("utf8").trim();
  if (!verifyUpdateSignature(assetBuffer, signatureBase64, publicKeyPem)) {
    return { result: { status: "error", message: "Update signature verification failed — this release may be corrupted or tampered with." } };
  }

  let stagedUpdatePath: string;
  try {
    stagedUpdatePath = await prepare(assetBuffer, signatureBase64);
  } catch (err) {
    return { result: { status: "error", message: `Couldn't prepare the update: ${errorMessage(err)}` } };
  }

  return { result: check, stagedUpdatePath };
}
