import { useEffect, useRef, useState } from "preact/hooks";
import type { Project } from "@bean/core";
import type { RoomMeta } from "@bean/host";
import { projectPathOf, type ProjectsStatus, type ProjectState } from "./agent-mode.js";

/** The chat's live destination (#1511, .memory/convention-project-gate.md): `established` once a session was admitted there or you
 * picked it ("" = Bean's scratch workspace); `unset` (maybe with a last-used suggestion) holds a first launch on the inline picker.
 * What pins it is the room's to say (`RoomMeta.project`). */
export function useChatProject(on: { meta: () => RoomMeta | undefined; home: () => boolean; say: (text: string) => void }) {
  // The project catalog's load (#1511): a failed or broken registry is not "no projects".
  const [projects, setProjects] = useState<Project[]>([]);
  const [catalog, setCatalog] = useState<ProjectsStatus>("loading");
  const catalogRef = useRef<ProjectsStatus>("loading");
  const revRef = useRef(0);
  const [state, setState] = useState<ProjectState>({ status: "unset" });
  const stateRef = useRef<ProjectState>({ status: "unset" }); // a send picks and launches in one tick
  // Use Scratch on the error picker: launches go to scratch though the catalog didn't load.
  const scratchRef = useRef(false);
  // A linked Discord thread's session project (#1588): it counts though projects.json may not list it.
  const threadRef = useRef<string | undefined>(undefined);

  const set = (st: ProjectState): void => { stateRef.current = st; setState(st); };
  const establish = (path: string): void => set({ status: "established", path });
  // A suggestion only fills an unset chat: it never overwrites an established destination.
  const suggest = (path: string | undefined): void => {
    if (stateRef.current.status === "unset") set({ status: "unset", ...(path !== undefined ? { suggestion: path } : {}) });
  };
  const load = (): void => {
    const rev = ++revRef.current;
    // Only the newest request lands: a slow, stale answer never overwrites a later one.
    const land = (st: ProjectsStatus, list?: Project[]): void => {
      if (rev !== revRef.current) return;
      if (list) setProjects(list);
      catalogRef.current = st;
      setCatalog(st);
    };
    land("loading");
    window.bean.listProjects().then((list) => land("loaded", list), () => land("error"));
  };
  const known = (p: string): boolean => projects.some((x) => x.path === p) || (p !== "" && p === threadRef.current);
  /** A path as the chat's project state holds it: a configured one, else "" (scratch). */
  const inChat = (p: string): string => (known(p) ? p : "");
  /** Every open session, and an active plan, runs in the chat's one project (#1453). */
  const pinned = (): string | undefined => { const p = on.meta()?.project; return p?.pinned ? p.path : undefined; };
  const locked = (): boolean => pinned() !== undefined || (on.meta()?.live?.length ?? 0) > 0;
  /** Where a launch from this chat goes now. */
  const launch = (): string => pinned() ?? projectPathOf(stateRef.current);

  // A restored destination that's no longer configured drops back to unset, said so — never a silent fall to scratch.
  useEffect(() => {
    const st = stateRef.current;
    if (catalog !== "loaded" || st.status !== "established" || st.path === "" || inChat(st.path) || locked()) return;
    set({ status: "unset" });
    on.say(`${st.path} isn't configured anymore — pick another`);
  }, [catalog, projects, state]);

  return {
    projects, catalog, state, load, establish, suggest, inChat, pinned, locked, launch, threadRef,
    /** What the project gate (agent-mode.ts) looks at. */
    gate: () => {
      const a = threadRef.current;
      return {
        state: stateRef.current, projectsStatus: catalogRef.current, explicitScratchOverride: scratchRef.current,
        projects: a && !projects.some((x) => x.path === a) ? [...projects, { name: a, path: a }] : projects,
      };
    },
    /** The inline picker's Use Scratch on a failed catalog: this chat's launches go to scratch. False = the chat is held to a project. */
    useScratch: (): boolean => {
      if (locked()) return false;
      scratchRef.current = true;
      establish("");
      return true;
    },
    /** The room's word on it, after `was`. */
    take: (was: RoomMeta | undefined): void => {
      const m = on.meta();
      const p = m?.project;
      // Home's destination lasts while something works there (5A): once the last ends, the next launch asks again, offering this one.
      if (!p && on.home() && !m?.live?.length && (was?.project?.pinned || was?.live?.length)) {
        scratchRef.current = false;
        set({ status: "unset", suggestion: was.project?.path ?? projectPathOf(stateRef.current) });
      }
      if (!p) return;
      if (!p.pinned) { suggest(p.path); return; }
      const st = stateRef.current;
      if (st.status === "established" && st.path === p.path) return;
      establish(p.path);
      if (p.path && !projects.some((x) => x.path === p.path)) load();
    },
  };
}
