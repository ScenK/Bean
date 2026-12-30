import { useEffect, useRef, useState } from "preact/hooks";
import { findRanges } from "./chat-find.js";

const ALL = "bean-find";
const CURRENT = "bean-find-current";
/** The message list of the chat on screen — a desktop chat or a synced one (only one is unhidden). */
const ROOT = ".bean-chat:not([hidden]) .bean-chat-scroll";

/** Cmd/Ctrl+F's find bar (#901) over the shown chat's messages. `seq` changes on every press, which
 * refocuses and selects the query. Highlights use the CSS Custom Highlight API under their own names
 * (chat-links.ts owns `bean-link`). `initial`: a sidebar message hit's query (#1352) — the chat may still be
 * loading, so live updates search until the first match, which is revealed like a typed query's. */
export function FindBar({ seq, initial, onClose }: { seq: number; initial?: string; onClose: () => void }) {
  const [query, setQuery] = useState(initial ?? "");
  const [count, setCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const currentRef = useRef(0);
  const queryRef = useRef(initial ?? "");
  const seekRef = useRef(!!initial);
  const stopRef = useRef((): void => {}); // ends the live updates and clears the highlights
  const backTo = useRef(document.activeElement).current; // focus to restore on close

  const root = (): Element | null => document.querySelector(ROOT);
  const unpaint = (): void => {
    if (typeof Highlight === "function") { CSS.highlights.delete(ALL); CSS.highlights.delete(CURRENT); }
  };
  const paint = (): void => {
    if (typeof Highlight !== "function") return;
    const ranges = rangesRef.current;
    const cur = ranges[currentRef.current];
    CSS.highlights.set(ALL, new Highlight(...ranges.filter((r) => r !== cur)));
    const hl = new Highlight(...(cur ? [cur] : []));
    hl.priority = 1;
    CSS.highlights.set(CURRENT, hl);
  };
  const reveal = (): void => {
    const r = rangesRef.current[currentRef.current];
    const list = root();
    if (!r || !list) return;
    // Innermost out, each scroll box up to and including the list (a wide table, an agent's Steps
    // pane, the list itself) centers the match on an axis where it's clipped; one already in view
    // doesn't jump. Never scrollIntoView: it also scrolls every ancestor above the list,
    // overflow:hidden included — a match near the end shoved the whole window up, blank below.
    const scrolls = /auto|scroll/;
    for (let a = r.startContainer.parentElement; a; a = a === list ? null : a.parentElement) {
      const s = getComputedStyle(a);
      const box = a.getBoundingClientRect();
      const m = r.getBoundingClientRect(); // fresh: an inner box may have just moved it
      if (scrolls.test(s.overflowX) && (m.left < box.left || m.right > box.right)) {
        a.scrollLeft += m.left + m.width / 2 - (box.left + box.width / 2); // clamped by the browser
      }
      if (scrolls.test(s.overflowY) && (m.top < box.top || m.bottom > box.bottom)) {
        a.scrollTop += m.top + m.height / 2 - (box.top + box.height / 2);
      }
    }
  };
  const select = (i: number, scroll: boolean): void => {
    currentRef.current = i;
    setCurrent(i);
    paint();
    if (scroll) reveal();
  };
  // `fresh`: a new query starts at the last match at or above the viewport's bottom; a live update
  // keeps the current index (clamped) and never scrolls.
  const search = (fresh: boolean): void => {
    const el = root();
    const ranges = el ? findRanges(el, queryRef.current) : [];
    rangesRef.current = ranges;
    setCount(ranges.length);
    if (seekRef.current && ranges.length > 0) { seekRef.current = false; fresh = true; }
    if (!fresh) { select(Math.min(currentRef.current, Math.max(0, ranges.length - 1)), false); return; }
    const bottom = el?.getBoundingClientRect().bottom ?? 0;
    let i = 0;
    ranges.forEach((r, k) => { if (r.getBoundingClientRect().top < bottom) i = k; });
    select(i, true);
  };
  const step = (by: number): void => {
    const n = rangesRef.current.length;
    if (n) select((currentRef.current + by + n) % n, true);
  };

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [seq]);
  // Streaming output, an opened <details>, a new message: re-run, one pass per frame.
  useEffect(() => {
    const el = root();
    let frame = 0;
    const obs = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; search(false); });
    });
    if (el) obs.observe(el, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    if (queryRef.current) search(false); // a prefilled query over a chat already on screen
    stopRef.current = () => {
      obs.disconnect();
      cancelAnimationFrame(frame);
      unpaint();
    };
    return stopRef.current;
  }, []);

  // Stops at once: Preact can run the unmount cleanup after the bar has left the DOM, and the close's own
  // render changes the list, so a live update would paint the highlights again.
  const close = (): void => {
    stopRef.current();
    onClose();
    if (backTo instanceof HTMLElement && backTo.isConnected) backTo.focus();
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault(); // the narrow window's sidebar overlay closes on an un-prevented Escape
      close();
    } else if (e.key === "Enter" && e.target === inputRef.current) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    }
  };

  return (
    <div class="bean-find" role="search" onKeyDown={onKeyDown}>
      <input
        ref={inputRef}
        type="text"
        class="bean-find-input"
        aria-label="Find in chat"
        placeholder="Find in chat"
        value={query}
        onInput={(e) => {
          const v = (e.target as HTMLInputElement).value;
          setQuery(v);
          queryRef.current = v;
          seekRef.current = false;
          search(true);
        }}
      />
      <span class="bean-find-count" role="status">
        {!query ? "" : count ? `${current + 1} of ${count}` : "No matches"}
      </span>
      <button type="button" class="bean-find-btn" aria-label="Previous match" title="Previous (⇧↩)" disabled={!count} onClick={() => step(-1)}>↑</button>
      <button type="button" class="bean-find-btn" aria-label="Next match" title="Next (↩)" disabled={!count} onClick={() => step(1)}>↓</button>
      <button type="button" class="bean-find-btn" aria-label="Close find" title="Close (Esc)" onClick={close}>✕</button>
    </div>
  );
}
