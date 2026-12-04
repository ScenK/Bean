import { useEffect, useState } from "preact/hooks";
import { coreOffline, useCoreStatus } from "./core-status.js";

/** The persona's name — what the main conversation and companion UI are called (#1001). Read on
 * mount, on every window focus, on `personaChanged` broadcasts (so an open window updates as soon as
 * Persona saves), and whenever a remote core (re)attaches (a read before that fails). `getPersona` is
 * a remote op, so it works on a remote core too. "Bean" (the default persona) until a read lands. */
export function usePersonaName(): string {
  const [name, setName] = useState("Bean");
  const offline = coreOffline(useCoreStatus());
  useEffect(() => {
    let seq = 0;
    const apply = (raw: unknown): void => {
      if (typeof raw === "string" && raw.trim()) setName(raw.trim());
    };
    const read = (): void => {
      const mine = ++seq;
      Promise.resolve().then(() => window.bean?.getPersona?.())
        .then((p) => { if (mine === seq) apply(p?.name); }, () => {});
    };
    if (!offline) read();
    window.addEventListener("focus", read);
    const off = window.bean?.onPersonaChanged?.((next) => { ++seq; apply(next); });
    return () => {
      window.removeEventListener("focus", read);
      off?.();
    };
  }, [offline]);
  return name;
}
