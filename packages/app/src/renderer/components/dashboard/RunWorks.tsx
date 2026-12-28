import { useEffect, useRef, useState } from "preact/hooks";
import type { WorkPage } from "@bean/core";
import type { DashboardRunTarget } from "../../../channels.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { shortRef, stateWord, things, titleOf } from "./desk.js";

/** What one run worked on, when that is several things (#1795). Read again each time it shows: Back comes here after a verdict. */
export function RunWorks({ run, open }: { run: DashboardRunTarget; open: (id: string) => void }) {
  const [page, setPage] = useState<WorkPage | undefined>(undefined);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const seq = useRef(0);
  const read = (): void => {
    const mine = ++seq.current;
    window.bean.workList({ section: "run", run }).then(
      (p) => { if (mine === seq.current) { setPage(p); setError(""); } }, (err) => { if (mine === seq.current) setError(stripIpcPrefix(err)); });
  };
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { setPage(undefined); read(); return () => { seq.current++; }; }, [run]);
  const now = new Date();
  return (
    <main class="bean-desk">
      <div class="bean-desk-wrap">
        <h1 class="bean-desk-heading" tabIndex={-1} ref={heading}>
          {page ? `This run worked on ${page.next ? "more than " : ""}${things(page.items.length)}` : error ? "Couldn't load what this run worked on" : "Loading…"}
        </h1>
        {error ? <p class="bean-desk-dim">{error} <button type="button" class="bean-desk-link" onClick={read}>Retry</button></p> : null}
        <ul class="bean-work-list">
          {page?.items.map((w) => (
            <li key={w.id} class="bean-work-listed">
              <button type="button" class="bean-desk-link bean-work-ref" onClick={() => open(w.id)}>{w.ref ? `${shortRef(w.ref)} ` : ""}{titleOf(w)}</button>
              <span class="bean-desk-dim">{stateWord(w, now)}</span>
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
