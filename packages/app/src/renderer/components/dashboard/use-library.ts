import { useEffect, useRef, useState } from "preact/hooks";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { addPage, type LibraryFilter, type LibraryList } from "./library.js";

const same = (a: LibraryFilter, b: LibraryFilter): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Finished work, a page at a time. Read again when the filter changes and when the list is `ready` again (back in view, or reconnected),
 * never on a timer: cards don't move while they are looked at. */
export function useLibrary(filter: LibraryFilter, ready: boolean) {
  const [list, setList] = useState<LibraryList | undefined>(undefined);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const busy = useRef(false);

  /** Up to `pages` pages, on from `held`. */
  const read = async (pages: number, held?: LibraryList): Promise<void> => {
    if (!ready) return;
    const mine = ++seq.current;
    busy.current = true;
    setLoading(true);
    try {
      let got = held;
      while (!got || (got.pages < pages && got.page.next)) {
        const page = await window.bean.workList({ section: "library", ...filter }, got?.page.next);
        if (mine !== seq.current) return;
        got = addPage(got, filter, page);
      }
      setList(got);
      setError("");
    } catch (err) {
      if (mine !== seq.current) return;
      setError(stripIpcPrefix(err));
      setList((l) => (l && same(l.filter, filter) ? l : undefined)); // another filter's cards are not this one's
    } finally {
      if (mine === seq.current) { busy.current = false; setLoading(false); }
    }
  };
  const refresh = (): Promise<void> => read(list && same(list.filter, filter) ? list.pages : 1);
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => { void latest.current(); }, [JSON.stringify(filter), ready]);
  useEffect(() => () => { seq.current++; }, []);

  return {
    list, error, loading, refresh: () => latest.current(),
    more: (): void => { if (list?.page.next && !busy.current) void read(list.pages + 1, list); },
  };
}
