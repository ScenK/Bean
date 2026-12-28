import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { WorkRow } from "@bean/core";
import { PlainText } from "../../shared/Markdown.js";
import { spineAt } from "../../shared/marks.js";
import { titleOf } from "./desk.js";
import { cardImage, cardLine, emptyText, hiddenText, KINDS, type LibraryFilter } from "./library.js";
import type { Desk } from "./use-desk.js";
import { useLibrary } from "./use-library.js";
import { sizeText } from "./work-page.js";

const TYPING_MS = 200;

/** Card images load one after the other. */
let line: Promise<unknown> = Promise.resolve();
function CardThumb({ work }: { work: WorkRow }) {
  const [src, setSrc] = useState<string | undefined>(undefined);
  const box = useRef<HTMLSpanElement>(null);
  const file = cardImage(work);
  useEffect(() => {
    setSrc(undefined);
    if (!file || !box.current) return;
    let on = true;
    let inView = false;
    let asked = false;
    const load = async (): Promise<void> => {
      if (!inView) { asked = false; return; } // scrolled past before its turn
      try {
        const f = await window.bean.workFile(work.id, file);
        if (on && !("missing" in f)) setSrc(`data:${f.mime};base64,${f.data}`);
      } catch { asked = false; } // tried again when it next comes into view
    };
    const seen = new IntersectionObserver((entries) => {
      inView = entries.at(-1)!.isIntersecting;
      if (!inView || asked) return;
      asked = true;
      line = line.then(load);
    });
    seen.observe(box.current);
    return () => { on = false; inView = false; seen.disconnect(); };
  }, [file]);
  return (
    <span ref={box} class="bean-desk-thumb" aria-hidden="true">
      {src ? <img src={src} alt="" /> : work.video ? <span class="bean-library-video">▶ Video</span> : <span class="bean-desk-sheet">{work.summary ? <PlainText text={work.summary} /> : "No summary"}</span>}
    </span>
  );
}

/** Everything that finished, with what it produced (#1789). `hidden` = the page of a work it opened is in front. */
export function LibraryView({ desk, project, hidden, showAll, open }: {
  desk: Desk; project: string | undefined; hidden: boolean; showAll: () => void; open: (id: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<LibraryFilter["kind"]>(undefined);
  const [undeclared, setUndeclared] = useState(false);
  const [largest, setLargest] = useState(false);
  const filter: LibraryFilter = {
    ...(project !== undefined ? { project } : {}), ...(q ? { q } : {}), ...(kind ? { kind } : {}), ...(undeclared ? { undeclared } : {}), ...(largest ? { sort: "bytes" as const } : {}),
  };
  const { list, error, loading, refresh, more } = useLibrary(filter, desk.support === "yes" && !desk.away && !hidden);
  const root = useRef<HTMLElement>(null);
  const end = useRef<HTMLButtonElement>(null);
  const opened = useRef<string | undefined>(undefined);
  const back = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), TYPING_MS);
    return () => clearTimeout(t);
  }, [typed]);
  // Back from a work: focus returns to its card, and the place is the one the list was left at.
  useLayoutEffect(() => {
    if (hidden || !opened.current) return;
    const card = [...root.current?.querySelectorAll<HTMLElement>("[data-work]") ?? []].find((el) => el.dataset.work === opened.current);
    opened.current = undefined;
    back.current = true;
    card?.focus({ preventScroll: true });
  }, [hidden]);
  // Reopened there: its card goes with the read that follows.
  useLayoutEffect(() => {
    if (!back.current || hidden) return;
    back.current = false;
    if (!document.activeElement || document.activeElement === document.body) heading.current?.focus();
  }, [list]);
  // The end of the list came into view, or is still there after a page was added.
  useEffect(() => {
    if (!end.current) return;
    const seen = new IntersectionObserver((entries) => { if (entries.at(-1)!.isIntersecting) more(); });
    seen.observe(end.current);
    return () => seen.disconnect();
  }, [list]);

  const page = list?.page;
  const empty = page?.items.length === 0 ? emptyText(list!.filter) : undefined;
  const allShown = undeclared || list?.filter.undeclared === true; // until the next read says how many are hidden
  const chip = (label: string, on: boolean, press: () => void) => (
    <button key={label} type="button" class="bean-library-chip" aria-pressed={on} onClick={press}>{label}</button>
  );
  return (
    <main class="bean-desk bean-library" ref={root} hidden={hidden}>
      <div class="bean-desk-wrap">
        <h1 class="bean-desk-heading" tabIndex={-1} ref={heading}>Library</h1>
        <p class="bean-desk-sub">{desk.away ?? "Everything that was finished, kept with its video, report or decision."}</p>
        <div class="bean-library-tools">
          <input
            ref={search} type="search" class="bean-input--boxed" aria-label="Search titles and summaries" placeholder="Search titles and summaries" maxLength={200}
            value={typed} onInput={(e) => setTyped(e.currentTarget.value)}
          />
          <div class="bean-library-chips" role="group" aria-label="Show">{KINDS.map((k) => chip(k.label, kind === k.kind, () => setKind(k.kind)))}</div>
        </div>
        <div class="bean-library-facts">
          {allShown || (page && page.hidden > 0) ? (
            <span>
              {allShown ? "Work with no ending set is shown." : hiddenText(page!.hidden)}{" "}
              <button type="button" class="bean-desk-link" aria-label={`${allShown ? "Hide" : "Show"} work with no ending set`} onClick={() => setUndeclared(!undeclared)}>{allShown ? "Hide" : "Show"}</button>
            </span>
          ) : null}
          {page && page.bytes > 0 ? <span>Files: {sizeText(page.bytes)} <button type="button" class="bean-desk-link" aria-pressed={largest} onClick={() => setLargest(!largest)}>Largest first</button></span> : null}
        </div>
        <p class="bean-library-status" role="status">
          {error && !desk.away ? <>Couldn&apos;t read the Library: {error} <button type="button" class="bean-desk-link" onClick={() => void refresh()}>Retry</button></>
            : empty ? <>{empty.text}{empty.all ? <> <button type="button" class="bean-desk-link" onClick={() => { showAll(); search.current?.focus(); }}>{empty.all}</button></> : null}</>
            : !page && !desk.away ? "Loading…" : null}
        </p>
        {page && page.items.length > 0 ? (
          <ul class="bean-library-cards" aria-busy={loading}>
            {page.items.map((w) => (
              <li key={w.id}>
                <button type="button" class="bean-library-card" data-work={w.id} onClick={() => { opened.current = w.id; open(w.id); }}>
                  <CardThumb work={w} />
                  <b><i class="bean-desk-spine" style={{ background: spineAt(desk.projects.findIndex((p) => p.name === w.project)) }} aria-hidden="true" />{titleOf(w)}</b>
                  <span class="bean-desk-dim">{cardLine(w, list!.filter.sort === "bytes")}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {page?.next ? <button ref={end} type="button" class="bean-desk-link bean-desk-more" aria-disabled={loading} onClick={more}>{loading ? "Loading more…" : "Show more"}</button> : null}
      </div>
    </main>
  );
}
