// What a list row or a notification shows of a markdown text. No node imports: the iOS page bundles it too.

/** Markdown's lines of prose without their marks, up to `max` characters in all; headings only when there is nothing else. */
export function plainLines(md: string, max: number): string[] {
  const prose: string[] = [];
  const headings: string[] = [];
  let fenced = false;
  let size = 0;
  for (const raw of md.split("\n")) {
    if (size >= max) break;
    const line = raw.slice(0, 1000).trim(); // bounds the patterns below on untrusted text
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || /^[-*_=|:\s]*$/.test(line)) continue; // blank, a rule, a table's rule
    const heading = /^#{1,6}\s/.test(line);
    const text = line
      .replace(/^#{1,6}\s+/, "").replace(/^(>\s?)+/, "").replace(/^([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|~~|`/g, "").replace(/(^|[\s(])[*_](\S[^*_]*)[*_](?=[\s).,:;!?]|$)/g, "$1$2")
      .replace(/^\|/, "").replaceAll("|", " ").replace(/\s+/g, " ").trim();
    if (!text) continue;
    (heading ? headings : prose).push(text);
    if (!heading) size += text.length;
  }
  return prose.length > 0 ? prose : headings;
}
export const PREVIEW_MAX = 240;
export const preview = (md: string): string => plainLines(md, PREVIEW_MAX).join(" ").slice(0, PREVIEW_MAX);
