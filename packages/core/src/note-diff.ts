/** Above this many LCS cells (after trimming the shared head and tail) the diff falls back to
 * counting lines — 4M cells is a 16 MB table, so a long note can't exhaust the heap. */
export const NOTE_DIFF_MAX_CELLS = 4_000_000;

/** Lines added to / removed from a note body (blank lines left out), by an LCS line diff — a
 * moved line counts as removed and added. Pure; shared by converse() and the card renderers. */
export function noteLineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const keep = (l: string): boolean => l.trim() !== "";
  let a = before.split("\n").filter(keep);
  let b = after.split("\n").filter(keep);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  a = a.slice(head, a.length - tail);
  b = b.slice(head, b.length - tail);
  const n = a.length;
  const m = b.length;
  if ((n + 1) * (m + 1) > NOTE_DIFF_MAX_CELLS) {
    // shortcut: a huge rewrite is diffed as line counts, so a moved line shows as unchanged; fine for a card summary.
    const left = new Map<string, number>();
    for (const l of a) left.set(l, (left.get(l) ?? 0) + 1);
    const added: string[] = [];
    for (const l of b) {
      const c = left.get(l) ?? 0;
      if (c > 0) left.set(l, c - 1); else added.push(l);
    }
    return { added, removed: a.filter((l) => { const c = left.get(l) ?? 0; if (c > 0) { left.set(l, c - 1); return true; } return false; }) };
  }
  // lcs[i * (m + 1) + j] = LCS length of a[i..] and b[j..]
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; }
    else if (j < m && (i === n || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) added.push(b[j++]!);
    else removed.push(a[i++]!);
  }
  return { added, removed };
}
