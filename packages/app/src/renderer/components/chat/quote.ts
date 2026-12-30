export { agentQuoted, CHAT_QUOTE_MAX as QUOTE_MAX, chatQuoteBlock as quoteBlock, mirrorQuote, quoteOf, seedQuote, validQuote } from "@bean/core/chat-transcript";

/** The text selected inside this bubble's own message, as displayed; undefined when nothing is, or when the
 * selection takes in any other text (another message, a label, the steps).
 * Clears a selection it read. */
export function selectedIn(bubble: Element | null): string | undefined {
  const own = bubble?.querySelector(":scope > .bean-md, :scope > .bean-bubble-text");
  const sel = window.getSelection();
  if (!own || !sel?.rangeCount) return undefined;
  const range = sel.getRangeAt(0);
  if (!range.intersectsNode(own)) return undefined;
  const inside = document.createRange();
  inside.selectNodeContents(own);
  if (range.compareBoundaryPoints(Range.START_TO_START, inside) > 0) inside.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, inside) < 0) inside.setEnd(range.endContainer, range.endOffset);
  // By the text shown, not by boundary: a triple-click ends its range in a later element, past the unselectable
  // time. Only a Selection gives text as shown, so narrow it, then clear it: the next Reply must not reuse it.
  const all = sel.toString();
  sel.removeAllRanges();
  sel.addRange(inside);
  const text = sel.toString();
  sel.removeAllRanges();
  return text.trim() === all.trim() ? text : undefined;
}
