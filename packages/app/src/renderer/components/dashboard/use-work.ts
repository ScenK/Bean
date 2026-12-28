import { useEffect, useRef, useState } from "preact/hooks";
import type { WorkDetail } from "@bean/core";
import { coreAwayText, useOnAttached } from "../../shared/core-read.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";

const POLL_MS = 5000; // the Desk's cadence

/** One work, read while its page is open. A failed read keeps the last answer. */
export function useWork(id: string) {
  const away = coreAwayText(useCoreStatus());
  const [detail, setDetail] = useState<WorkDetail | undefined>(undefined);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const refresh = async (): Promise<void> => {
    if (away) return;
    const mine = ++seq.current;
    try {
      const got = await window.bean.workGet(id);
      if (mine === seq.current) { setDetail(got); setError(""); }
    } catch (err) {
      if (mine === seq.current) setError(stripIpcPrefix(err));
    }
  };
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    void latest.current();
    const t = setInterval(() => void latest.current(), POLL_MS);
    return () => { clearInterval(t); seq.current++; };
  }, []);
  useOnAttached(() => { void latest.current(); });
  return { detail, error, away, refresh: () => latest.current() };
}
