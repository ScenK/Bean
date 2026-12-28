import { useEffect, useRef, useState } from "preact/hooks";
import { DashboardPanel } from "./DashboardPanel.js";
import { DeskView, type DeskPlace } from "./DeskView.js";
import { LibraryView } from "./LibraryView.js";
import { WorkPage } from "./WorkPage.js";
import { useDesk } from "./use-desk.js";
import { checksOf } from "./desk.js";
import { spineAt } from "../../shared/marks.js";
import { unsupportedCopy } from "../../shared/remote-refusal.js";
import type { DashboardRunTarget, Theme } from "../../../channels.js";

export function DashboardWindow() {
  const [theme, setTheme] = useState<Theme>("hearth");
  const [picked, setPicked] = useState<"desk" | "library" | "runs">("desk");
  /** The open work, below it the ones Back goes through; empty = the list. */
  const [works, setWorks] = useState<string[]>([]);
  const [place, setPlace] = useState<DeskPlace | undefined>(undefined);
  const [project, setProject] = useState<string | undefined>(undefined);
  const [run, setRun] = useState<DashboardRunTarget | undefined>(undefined);
  const runsNav = useRef<HTMLButtonElement>(null);
  const desk = useDesk(picked, project);
  const tooOld = desk.support === "no";
  const view = tooOld ? "runs" : picked;

  useEffect(() => {
    window.bean.getTheme().then(setTheme);
    window.bean.onThemeChanged(setTheme);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const total = desk.waiting.reduce((n, w) => n + w.count, 0);
  // The registry's, then any other that something waits in: a project that was removed or renamed.
  const names = [...new Set([...desk.projects.map((p) => p.name), ...desk.waiting.flatMap((w) => w.project ?? []), ...(project !== undefined ? [project] : [])])];
  const list = (of: "desk" | "library"): void => { setWorks([]); setPlace(undefined); setPicked(of); };
  const work = works.at(-1);
  const checks = view !== "runs" && desk.data ? checksOf(desk.data.routines, desk.data.states, desk.data.at) : undefined;
  const filter = (name: string | undefined, index: number) => (
    <button key={name ?? ""} type="button" class="bean-desk-nav" aria-pressed={project === name} onClick={() => { setProject(name); list(view === "library" ? "library" : "desk"); }}>
      <span class="bean-desk-nav-name">
        {name === undefined ? "All projects" : <><i class="bean-desk-spine" style={{ background: spineAt(index) }} aria-hidden="true" />{name}</>}
      </span>
    </button>
  );

  return (
    <div class="bean-dashboard">
      <div class="bean-desk-app">
        <nav class="bean-desk-rail" aria-label="Dashboard">
          <div class="bean-desk-views">
            <button type="button" class="bean-desk-nav" aria-current={view === "desk" ? "page" : undefined} disabled={tooOld} onClick={() => list("desk")}>
              Desk{total > 0 && !tooOld ? <span class="bean-desk-nav-count">{total}</span> : null}
            </button>
            <button type="button" class="bean-desk-nav" aria-current={view === "library" ? "page" : undefined} disabled={tooOld} onClick={() => list("library")}>Library</button>
            <button ref={runsNav} type="button" class="bean-desk-nav" aria-current={view === "runs" ? "page" : undefined} onClick={() => setPicked("runs")}>Runs</button>
          </div>
          {tooOld ? <p class="bean-desk-dim bean-desk-rail-note">{unsupportedCopy(desk.caps)}</p> : null}
          {view !== "runs" ? (
            <>
              <h2 class="bean-desk-rail-label">Projects</h2>
              <div class="bean-desk-projects">
                {filter(undefined, -1)}
                {names.map((n) => filter(n, desk.projects.findIndex((p) => p.name === n)))}
              </div>
            </>
          ) : null}
          {checks && checks.failing.length + checks.quiet > 0 ? (
            <footer class="bean-desk-checks">
              {checks.failing.length > 0 ? (
                <button type="button" class="bean-desk-checks-link bean-desk-checks-link--bad" onClick={() => void window.bean.openComponent("routines", { routine: checks.failing[0]! })}>
                  {checks.failing.length} sprout{checks.failing.length === 1 ? "" : "s"} can&apos;t check: {checks.failing.join(", ")}.
                </button>
              ) : null}
              {checks.quiet > 0 ? (
                <button type="button" class="bean-desk-checks-link" onClick={() => void window.bean.openComponent("routines")}>
                  {checks.quiet} sprout{checks.quiet === 1 ? "" : "s"} checked, nothing found.
                </button>
              ) : null}
            </footer>
          ) : null}
        </nav>
        {view === "runs" ? null : work !== undefined ? (
          <WorkPage
            key={work} id={work} desk={desk} back={() => setWorks(works.slice(0, -1))} open={(id) => setWorks([...works, id])}
            openRun={(t) => { setRun({ ...t }); setPicked("runs"); runsNav.current?.focus(); }}
          />
        ) : view === "desk" ? (
          <DeskView desk={desk} project={project} showAll={() => setProject(undefined)} from={place} open={(p) => { setPlace(p); setWorks([p.work]); }} />
        ) : null}
        {/* Stays behind the page of a work it opened: Back finds its filters, pages and place. */}
        {view === "library" ? <LibraryView desk={desk} project={project} hidden={work !== undefined} showAll={() => setProject(undefined)} open={(id) => setWorks([id])} /> : null}
        {/* Stays mounted: main pushes a run or signals link to it, whichever view is up. */}
        <div class="bean-desk-runs" hidden={view !== "runs"}>
          <DashboardPanel open={run} onTarget={() => setPicked("runs")} />
        </div>
      </div>
    </div>
  );
}
