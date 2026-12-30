import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { DeviceKind } from "@bean/core";
import { CopyButton } from "../../shared/CopyButton.js";

export const DEVICES: Record<DeviceKind, string> = { mac: "Mac", windows: "Windows", ios: "iPhone", ipad: "iPad" };

const KEEP_MS = 400;
type Fields = Record<string, string>;
const same = (a: Fields, b: Fields): boolean => Object.keys(a).every((k) => a[k] === b[k]);

/** The text fields of a waiting card (#1924): typed here, kept in the chat soon after, so a reload or another device finds
 * them. `shown` = the card as the chat has it; once it isn't `open`, that is what the fields say. `lost` = what was typed
 * here into a card that started without it. */
export function useCardDraft<T extends Fields>(shown: T, open: boolean, keep: ((draft: T) => void) | undefined): { value: T; set: (draft: T) => void; flush: () => void; submit: (draft: T) => void; lost?: T } {
  const [draft, setDraft] = useState(shown);
  /** The chat's text this window last followed. */
  const [base, setBase] = useState(shown);
  const now = useRef({ draft, open, keep });
  Object.assign(now.current, { open, keep });
  /** Sent, and not back yet. */
  const told = useRef<T | undefined>(undefined);
  /** The last text typed or confirmed here: kept however often the chat's own replaces what the fields say. */
  const authored = useRef<T | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const set = (next: T): void => {
    authored.current = now.current.draft = next;
    setDraft(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, KEEP_MS);
  };
  const flush = (): void => {
    if (timer.current === undefined) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    if (!now.current.open || !now.current.keep) return;
    told.current = now.current.draft;
    now.current.keep(now.current.draft);
  };
  /** A confirm goes out with `next`: text typed before that isn't in it was given up here, not lost. */
  const submit = (next: T): void => { if (authored.current || !same(next, shown)) authored.current = next; };
  useEffect(() => {
    const mine = told.current !== undefined && same(told.current, shown);
    if (mine) told.current = undefined;
    else if (same(now.current.draft, base)) setDraft(now.current.draft = shown);
    setBase(shown);
  }, [JSON.stringify(shown)]);
  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, []);
  const lost = !open && authored.current && !same(authored.current, shown) ? authored.current : undefined;
  return { value: open ? draft : shown, set, flush, submit, ...(lost ? { lost } : {}) };
}

/** A card another device started while its text was being edited here: the edits didn't go along, so they can be copied. */
export const lostEdits = (text: string | undefined, by: DeviceKind | undefined): JSX.Element | null => (text === undefined ? null : (
  <div class="bean-offer-ask" role="note">
    {`Already started on ${by ? DEVICES[by] : "another device"} · `}
    <CopyButton class="bean-btn bean-btn--ghost" label="Copy my edits" text={text}>Copy my edits</CopyButton>
  </div>
));
