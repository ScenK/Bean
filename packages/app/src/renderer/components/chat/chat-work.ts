import { useEffect, useRef, useState } from "preact/hooks";
import type { PlanProgress, WorkRow } from "@bean/core";
import { useOnAttached } from "../../shared/core-read.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { focusComposer } from "./focus-composer.js";

/** This chat's work in the Dashboard (#1792), read while the chat is on screen: looking at it is what marks
 * an agent's finished turn as seen, and the header's Done closes it. */
export function useChatWork(on: {
  threadId: string | undefined; hidden: boolean; incognito: boolean; can: boolean;
  /** As of now: the chat's id, unless it has no work of its own (Home). `private` = off the record: its work is gone. */
  now: () => { id: string | undefined; hidden: boolean; private: boolean; gone: boolean };
  say: (text: string) => void;
}) {
  const [work, setWork] = useState<WorkRow | undefined>(undefined);
  /** How far the chat's last plan got, from its work (#1793). */
  const [planProgress, setPlanProgress] = useState<PlanProgress | undefined>(undefined);
  const seq = useRef(0);
  const looking = (): boolean => !on.now().hidden && document.visibilityState === "visible";
  const readNow = (): void => {
    const { id, private: off } = on.now();
    const mine = ++seq.current;
    const stale = (): boolean => on.now().gone || mine !== seq.current;
    if (off) { setWork(undefined); setPlanProgress(undefined); return; }
    if (!looking() || id === undefined || !on.can) return;
    window.bean.workGet(id).then((got) => {
      if (stale()) return;
      const detail = got && !("gone" in got) ? got : undefined;
      const w = detail?.work;
      setWork(w);
      setPlanProgress(detail?.entries.findLast((e) => e.kind === "plan")?.payload);
      if (w?.ask !== "read" || !w.entryId || !looking()) return;
      window.bean.workAct(w.id, { kind: "seen", entryId: w.entryId }).then((r) => { if ("ok" in r && r.work && !stale()) setWork(r.work); }, () => {});
    }, () => {});
  };
  const readRef = useRef(readNow);
  readRef.current = readNow;
  const read = (): void => readRef.current();
  useEffect(read, [on.hidden, on.threadId, on.incognito, on.can]);
  useOnAttached(read);
  useEffect(() => {
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    return () => { document.removeEventListener("visibilitychange", read); window.removeEventListener("focus", read); };
  }, []);
  const finish = (w: WorkRow): void => {
    window.bean.workAct(w.id, { kind: "done" }).then((r) => {
      if (on.now().gone) return;
      if ("refused" in r) on.say(r.refused);
      else focusComposer();
      read();
    }, (err: unknown) => { if (!on.now().gone) on.say(stripIpcPrefix(err)); });
  };
  return { planProgress, read, finish: work && work.state !== "closed" && !work.chat?.running ? () => finish(work) : undefined };
}
