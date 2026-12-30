import { useRef, useState } from "preact/hooks";
import type { LiveCli } from "@bean/core";
import type { RoomMeta } from "@bean/host";
import type { LivePool, LiveState } from "./chat-session-util.js";

type MetaLive = NonNullable<RoomMeta["live"]>[number];

/** The chat's sessions in this window once its room said which ones run (#1943): the ones it has take the room's word on how
 * they go, the ones it never started are adopted (a reload, another window, the thread), and an adopted one the room no longer
 * lists is gone. One started here ends by its own `ended` event, which says why. `skip` = agents this window is opening now:
 * their session is its own. `over` = sessions this window ended.
 * `held` = ones this window has though it doesn't know them yet (it was reloaded). */
export function mergeLive(pool: LivePool, live: readonly MetaLive[], skip: { has(agent: LiveCli): boolean }, over: ReadonlySet<string>, newKey: () => string, held: { has(sessionId: string): boolean } = new Set()): { pool: LivePool; adopted: LiveState[]; gone: LiveState[] } {
  const next: LivePool = {};
  const gone: LiveState[] = [];
  for (const cur of Object.values(pool)) {
    const m = live.find((x) => x.sessionId === cur.sessionId);
    if (m) next[cur.agent] = asRoom(cur, m);
    else if (cur.adopted) gone.push(cur);
    else next[cur.agent] = cur;
  }
  const adopted: LiveState[] = [];
  // Ending and its successor may both be listed: the one that stays.
  for (const m of [...live].sort((a, b) => Number(a.state === "stopping") - Number(b.state === "stopping"))) {
    if (next[m.agent] || skip.has(m.agent) || over.has(m.sessionId)) continue;
    const l = asRoom({ key: newKey(), agent: m.agent, sessionId: m.sessionId, turns: 0, busy: false, queued: [], rows: [], adopted: !held.has(m.sessionId) }, m);
    adopted.push(next[m.agent] = l);
  }
  return { pool: next, adopted, gone };
}

function asRoom(l: LiveState, m: MetaLive): LiveState {
  const stopping = m.state === "stopping";
  const busy = m.state !== "open";
  const model = m.model ?? l.model;
  const effort = m.effort ?? l.effort;
  const projectPath = l.projectPath ?? m.project;
  if (l.busy === busy && (l.stopping ?? false) === stopping && l.turns === m.turns && l.model === model && l.projectPath === projectPath && l.effort === effort) return l;
  return { ...l, busy, stopping, turns: m.turns, ...(projectPath !== undefined ? { projectPath } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** This window's side of the chat's agent sessions, one per CLI (#1452): switching who you talk to never ends one. */
export function useLivePool(mountId: string) {
  const [lives, setLives] = useState<LivePool>({});
  const livesRef = useRef<LivePool>({});
  // Sessions this window follows: events from any other (a start abandoned mid-startup) are ignored.
  const knownSessionsRef = useRef(new Set<string>());
  // What the room's list must not bring back: sessions that ended or were ended here, and an agent whose start or reopen (by key) still waits for its answer.
  const overRef = useRef(new Set<string>());
  const openingRef = useRef(new Map<LiveCli, string>());
  // The ones this window holds: the core tells only the holder of a session how it goes. A reload keeps them.
  const heldKey = `bean.chat.held:${mountId}`;
  const heldRef = useRef<Set<string> | undefined>(undefined);
  heldRef.current ??= new Set(JSON.parse(sessionStorage.getItem(heldKey) ?? "[]") as string[]);
  const put = (pool: LivePool): void => { livesRef.current = pool; setLives(pool); };
  return {
    lives, livesRef, knownSessionsRef, overRef, openingRef,
    hold: (sessionId: string, on: boolean): void => {
      const held = heldRef.current!;
      if (held.has(sessionId) === on) return;
      if (on) held.add(sessionId); else held.delete(sessionId);
      if (held.size) sessionStorage.setItem(heldKey, JSON.stringify([...held])); else sessionStorage.removeItem(heldKey);
    },
    openLives: (): LiveState[] => Object.values(livesRef.current),
    setLive: (agent: LiveCli, l: LiveState | undefined): void => {
      const { [agent]: _, ...rest } = livesRef.current;
      put(l ? { ...livesRef.current, [agent]: l } : rest); // an update keeps its place in the roster
    },
    endLive: (sessionId: string, ended?: true): void => {
      if (sessionId) overRef.current.add(sessionId);
      void (ended ? window.bean.liveStop(sessionId, mountId, true) : window.bean.liveStop(sessionId, mountId));
    },
    /** Takes the room's list; answers what came and what is gone. */
    adoptLives: (live: readonly MetaLive[]): { adopted: LiveState[]; gone: LiveState[] } => {
      const { pool, adopted, gone } = mergeLive(livesRef.current, live, openingRef.current, overRef.current, () => crypto.randomUUID(), heldRef.current);
      if (adopted.length || gone.length || Object.values(pool).some((l) => livesRef.current[l.agent] !== l)) put(pool);
      for (const l of adopted) knownSessionsRef.current.add(l.sessionId!);
      return { adopted, gone };
    },
  };
}
