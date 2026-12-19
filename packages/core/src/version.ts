// Renderer-safe (no node imports): the shell's windows compare core and shell versions too.

/** Compares two "vX.Y.Z"/"X.Y.Z" version strings. Positive when `a` is newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const partsOf = (v: string): number[] => v.replace(/^v/, "").split(".").map((n) => Number(n) || 0);
  const pa = partsOf(a);
  const pb = partsOf(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
