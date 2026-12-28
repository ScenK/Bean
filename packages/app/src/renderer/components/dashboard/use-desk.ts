import { useEffect, useRef, useState } from "preact/hooks";
import type { Project, Routine, WorkListFilter, WorkPage } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useOnAttached } from "../../shared/core-read.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { recentSince } from "./desk.js";

const VISIT_KEY = "bean.dashboard.deskVisit";
const POLL_MS = 5000; // the Runs panel's cadence

export type DeskSection = "waiting" | "moving" | "recent";
export interface DeskData {
  project: string | undefined;
  waiting: WorkPage; moving: WorkPage; recent: WorkPage;
  routines: Routine[]; states: Record<string, RoutineStateView>;
  at: Date;
  /** How many pages each section holds. */
  pages: Record<DeskSection, number>;
}

const readVisit = (): string | undefined => { try { return localStorage.getItem(VISIT_KEY) ?? undefined; } catch { return undefined; } };

/** Reads the works while the window is open: everything unless Runs shows, then only how much waits. */
export function useDesk(view: "desk" | "library" | "runs", project: string | undefined) {
  const active = view !== "runs"; // a work's page, also from the Library, needs the sprouts and projects
  const caps = useCapabilities();
  // A core from before #1786 runs workList, but its rows don't name their run: no Desk either.
  const listed = caps.support("workList");
  const support = listed === "yes" ? caps.workRows : listed;
  const away = coreAwayText(useCoreStatus());
  // The visit before this window: moving between the views isn't a new one.
  const [lastVisit] = useState(readVisit);
  const [data, setData] = useState<DeskData | undefined>(undefined);
  const [waiting, setWaiting] = useState<WorkPage["waiting"]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState("");
  const [pages, setPages] = useState<Record<DeskSection, number>>({ waiting: 1, moving: 1, recent: 1 });
  const seq = useRef(0);
  const busy = useRef(false);

  const refresh = async (): Promise<void> => {
    if (support !== "yes" || away) return;
    const mine = ++seq.current;
    busy.current = true;
    /** The first `pages[section]` pages as one. */
    const list = async (section: DeskSection, more: Partial<WorkListFilter> = {}): Promise<WorkPage> => {
      const filter: WorkListFilter = { section, ...(project !== undefined ? { project } : {}), ...more };
      const page = await window.bean.workList(filter);
      for (let n = 1; n < pages[section] && page.next; n++) {
        const next = await window.bean.workList(filter, page.next);
        page.items = [...page.items, ...next.items.filter((w) => !page.items.some((x) => x.id === w.id))];
        page.next = next.next;
      }
      return page;
    };
    try {
      const now = new Date();
      const [w, rest] = await Promise.all([list("waiting"), active ? Promise.all([
        list("moving"), list("recent", { since: recentSince(lastVisit, now) }), window.bean.routinesList(), window.bean.routinesState(),
      ]) : undefined]);
      if (mine !== seq.current) return;
      setWaiting(w.waiting);
      setError("");
      if (!rest) return;
      const [moving, recent, routines, states] = rest;
      setData({ project, waiting: w, moving, recent, routines, states, at: now, pages });
      if (view === "desk") try { localStorage.setItem(VISIT_KEY, now.toISOString()); } catch { /* private mode: every open is the first */ }
    } catch (err) {
      if (mine === seq.current) setError(stripIpcPrefix(err));
    } finally {
      if (mine === seq.current) busy.current = false;
    }
  };
  const latest = useRef(refresh);
  latest.current = refresh;

  useEffect(() => { void latest.current(); }, [support, view, project, pages]);
  useOnAttached(() => { void latest.current(); });
  useEffect(() => {
    const t = setInterval(() => { if (!busy.current) void latest.current(); }, POLL_MS);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (support === "yes" && active) window.bean.listProjects().then(setProjects, () => {}); // a broken registry still lists work
  }, [support, active]);

  return {
    support, caps, away, data, waiting, projects, error, firstVisit: lastVisit === undefined,
    refresh: () => latest.current(),
    showMore: (section: DeskSection): void => setPages((p) => ({ ...p, [section]: p[section] + 1 })),
  };
}
export type Desk = ReturnType<typeof useDesk>;
