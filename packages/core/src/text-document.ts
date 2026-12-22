// Node-free (exported as `@bean/core/text-document`): what counts as a text file attached to a desktop
// chat (#1628). The renderer checks a drop with it and the host checks every turn again.

/** Decoded-size cap: the file is sent again on every turn. */
export const MAX_TEXT_DOCUMENT_BYTES = 1024 * 1024;

/** By extension: the reported file type is often blank for these. */
export const isTextDocument = (name: string): boolean => /\.(txt|md|csv)$/i.test(name);

/** A base64 payload as text, whole, or a user-facing reason it can't be attached. */
export function readTextDocument(data: string): { text: string } | { problem: string } {
  const tooLarge = { problem: "Text files must be 1 MB or smaller." };
  if (data.length > Math.ceil(MAX_TEXT_DOCUMENT_BYTES / 3) * 4) return tooLarge;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  } catch {
    return { problem: "That file couldn't be read." };
  }
  if (bytes.length > MAX_TEXT_DOCUMENT_BYTES) return tooLarge;
  if (bytes.includes(0)) return { problem: "That file isn't plain text — it holds binary data, or isn't saved as UTF-8." };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); // drops a leading byte order mark
    return text ? { text } : { problem: "That file is empty." };
  } catch {
    return { problem: "That file isn't UTF-8 text — save it as UTF-8 and try again." };
  }
}

/** The line that stands in for an attached document wherever its bytes aren't (history, saves, handoffs). */
export const documentMarker = (name: string, note = ""): string =>
  `[${isTextDocument(name) ? "File" : "PDF"} attached: ${name}${note}]`;
