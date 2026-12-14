// packages/core/src/agent-image-links.ts
// Node-free (exported as `@bean/core/agent-image-links`): how a saved desktop reply carries the images
// a live agent generated (#1407). The saved thread keeps the paths as `agentImages` AND appends one
// `[name](file:///…)` line per path to the reply's text/display (older shells and thread search read
// those). Every reader that feeds a model takes that exact suffix off again (`savedReplyText`).

/** `file:///…` for an absolute POSIX path, every segment percent-encoded — spaces, `#`, `%`,
 * parentheses and brackets included, so the URL survives Markdown and chat-file-preview's `#` strip. */
export function imageFileUrl(path: string): string {
  const enc = (seg: string): string => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `file://${path.split("/").map(enc).join("/")}`;
}

/** One `[name](file:///…)` Markdown line per path. */
export function imageFileLinks(paths: readonly string[]): string {
  return paths.map((p) => `[${(p.split("/").pop() || p).replace(/[\\[\]*_`]/g, "\\$&")}](${imageFileUrl(p)})`).join("\n");
}

/** A reply's text as saved: `paths`' link lines appended. */
export function withImageLinks(text: string, paths: readonly string[] | undefined): string {
  if (!paths?.length) return text;
  return `${text}${text ? "\n\n" : ""}${imageFileLinks(paths)}`;
}

/** withImageLinks undone: removes exactly one suffix those `paths` produce, nothing else — so an
 * agent's own links stay. */
export function withoutImageLinks(text: string, paths: readonly string[] | undefined): string {
  if (!paths?.length) return text;
  const links = imageFileLinks(paths);
  if (text === links) return "";
  return text.endsWith(`\n\n${links}`) ? text.slice(0, -(links.length + 2)) : text;
}

/** A saved (serialized, read loosely) reply's text without its appended image links. */
export function savedReplyText(text: string, agentImages: unknown): string {
  return Array.isArray(agentImages) ? withoutImageLinks(text, agentImages.filter((p): p is string => typeof p === "string")) : text;
}
