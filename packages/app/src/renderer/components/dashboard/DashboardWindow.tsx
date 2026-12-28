import { useEffect, useRef, useState } from "preact/hooks";
import { DashboardPanel } from "./DashboardPanel.js";
import { DeskView } from "./DeskView.js";
import { useDesk } from "./use-desk.js";
import { checksOf } from "./desk.js";
import { spineAt } from "../../shared/marks.js";
import { unsupportedCopy } from "../../shared/remote-refusal.js";
import type { DashboardRunTarget, Theme } from "../../../channels.js";

export function DashboardWindow() {
  const [theme, setTheme] = useState<Theme>("hearth");
  const [picked, setPicked] = useState<"desk" | "runs">("runs"); // the Desk opens first once it has work pages (#1787)
  const [project, setProject] = useState<string | undefined>(undefined);
  const [run, setRun] = useState<DashboardRunTarget | undefined>(undefined);
  const runsNav = useRef<HTMLButtonElement>(null);
  const desk = useDesk(picked === "desk", project);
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
  const checks = view === "desk" && desk.data ? checksOf(desk.data.routines, desk.data.states, desk.data.at) : undefined;
  const filter = (name: string | undefined, index: number) => (
    <button key={name ?? ""} type="button" class="bean-desk-nav" aria-pressed={project === name} onClick={() => { setProject(name); setPicked("desk"); }}>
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
            <button type="button" class="bean-desk-nav" aria-current={view === "desk" ? "page" : undefined} disabled={tooOld} onClick={() => setPicked("desk")}>
              Desk{total > 0 && !tooOld ? <span class="bean-desk-nav-count">{total}</span> : null}
            </button>
            <button ref={runsNav} type="button" class="bean-desk-nav" aria-current={view === "runs" ? "page" : undefined} onClick={() => setPicked("runs")}>Runs</button>
          </div>
          {tooOld ? <p class="bean-desk-dim bean-desk-rail-note">{unsupportedCopy(desk.caps)}</p> : null}
          {view === "desk" ? (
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
        {view === "desk" ? (
          <DeskView desk={desk} project={project} showAll={() => setProject(undefined)} openRun={(t) => { setRun({ ...t }); setPicked("runs"); runsNav.current?.focus(); }} />
        ) : null}
        {/* Stays mounted: main pushes a run or signals link to it, whichever view is up. */}
        <div class="bean-desk-runs" hidden={view !== "runs"}>
          <DashboardPanel open={run} onTarget={() => setPicked("runs")} />
        </div>
      </div>
    </div>
  );
}
