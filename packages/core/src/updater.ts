import { createPublicKey, verify } from "node:crypto";
import { compareVersions } from "./version.js";

export { compareVersions };

export interface GithubReleaseAsset {
  name: string;
  browserDownloadUrl: string;
}

export interface GithubReleaseInfo {
  tagName: string;
  body: string;
  assets: GithubReleaseAsset[];
}

export type UpdateCheckResult =
  | { status: "up-to-date" }
  | { status: "available"; version: string; notes: string; assetUrl: string; sigUrl: string }
  | { status: "error"; message: string };

/** The desktop shell an update is for: the macOS arm64 zip or the Windows NSIS installer. */
export type UpdateTarget = "darwin" | "win32";

/** Decides whether `release` is newer than `currentVersion` and picks the `target`'s asset (the
 * arm64 mac zip, or the exact versioned Windows installer) + its signature sidecar. Pure — takes
 * an already-fetched release payload, no network IO. */
export function checkForUpdate(currentVersion: string, release: GithubReleaseInfo, target: UpdateTarget = "darwin"): UpdateCheckResult {
  const latestVersion = release.tagName.replace(/^v/, "");
  if (compareVersions(latestVersion, currentVersion) <= 0) return { status: "up-to-date" };

  // electron-builder names it "Bean Setup <ver>.exe"; GitHub's upload turns the spaces into dots.
  const winNames = [`Bean.Setup.${latestVersion}.exe`, `Bean Setup ${latestVersion}.exe`];
  const asset = target === "win32"
    ? release.assets.find((a) => winNames.includes(a.name))
    : release.assets.find((a) => a.name.endsWith("-arm64-mac.zip"));
  const sigAsset = asset && release.assets.find((a) => a.name === `${asset.name}.sig`);
  if (!asset || !sigAsset) {
    // The Windows workflow uploads after the macOS one may already have published the release.
    if (target === "win32") return { status: "error", message: `Windows installer isn't published for v${latestVersion} yet — try again in a few minutes.` };
    if (!asset) return { status: "error", message: `Release ${release.tagName} has no arm64 mac zip asset.` };
    return { status: "error", message: `Release ${release.tagName} is missing its update signature.` };
  }

  return {
    status: "available",
    version: latestVersion,
    notes: release.body,
    assetUrl: asset.browserDownloadUrl,
    sigUrl: sigAsset.browserDownloadUrl,
  };
}

export type CoreUpdateCheck =
  | { status: "up-to-date"; version: string }
  | { status: "available"; version: string; tarUrl: string; sigUrl: string }
  | { status: "error"; message: string };

/** A version string that is safe as a directory name (no `/`, never `.` or `..`) — the same set
 * install.sh accepts from `--version`. */
const CORE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

/** The headless core's counterpart of `checkForUpdate` (#837): newer than `currentVersion`, with
 * its `bean-core-<ver>.tar.gz` and `.sig` attached. Pure. */
export function checkForCoreUpdate(currentVersion: string, release: GithubReleaseInfo): CoreUpdateCheck {
  const version = release.tagName.replace(/^v/, "");
  if (!CORE_VERSION_RE.test(version)) return { status: "error", message: `Release tag ${JSON.stringify(release.tagName)} isn't a version.` };
  if (compareVersions(version, currentVersion) <= 0) return { status: "up-to-date", version };
  const name = `bean-core-${version}.tar.gz`;
  const tar = release.assets.find((a) => a.name === name);
  if (!tar) return { status: "error", message: `Release ${release.tagName} has no ${name}.` };
  const sig = release.assets.find((a) => a.name === `${name}.sig`);
  if (!sig) return { status: "error", message: `Release ${release.tagName} is missing ${name}.sig.` };
  return { status: "available", version, tarUrl: tar.browserDownloadUrl, sigUrl: sig.browserDownloadUrl };
}

/** The contract versions a peer speaks, both ends included. */
export interface ContractRange { min: number; max: number }
/** `10`, or `10..11` — as `bean-core --version` prints it. */
export const contractText = ({ min, max }: ContractRange): string => (min === max ? `${min}` : `${min}..${max}`);

/** Checks an unpacked core's `--version` line (`bean-core <ver> contract <n>` or `<min>..<max>`) before
 * anything switches to it: the version the release promised, and — when `contract` is given (a shell's
 * update, which must reattach afterwards) — an overlapping contract range. Returns why not, or undefined. */
export function checkCorePreflight(output: string, expect: { version: string; contract?: ContractRange }): string | undefined {
  const m = /^bean-core (\S+) contract (\d+)(?:\.\.(\d+))?$/.exec(output.trim());
  const range = { min: Number(m?.[2]), max: Number(m?.[3] ?? m?.[2]) };
  if (!m || range.min < 1 || range.min > range.max) return `The new core's --version printed ${JSON.stringify(output.trim().slice(0, 200))}.`;
  if (m[1] !== expect.version) return `The new core reports version ${m[1]}, not ${expect.version}.`;
  if (expect.contract && (range.min > expect.contract.max || range.max < expect.contract.min)) {
    return `The new core speaks contract v${contractText(range)}, this shell v${contractText(expect.contract)}; update both the shell and the core.`;
  }
  return undefined;
}

/** Verifies an update's Ed25519 signature against the committed public key. Never throws —
 * a malformed key/signature/data combination is just an invalid signature. */
export function verifyUpdateSignature(data: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const publicKey = createPublicKey(publicKeyPem);
    const signature = Buffer.from(signatureBase64, "base64");
    return verify(null, data, publicKey, signature);
  } catch {
    return false;
  }
}
