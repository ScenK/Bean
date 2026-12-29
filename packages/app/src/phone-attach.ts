import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function phoneAttachFile(userDataDir: string): string {
  return join(userDataDir, "phone-attach.json");
}

/** Missing or corrupt = off. */
export function loadPhoneAttach(file: string): boolean {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { on?: unknown } | null)?.on === true;
  } catch {
    return false;
  }
}

/** "Allow my phone to connect": the local core's remote attach socket, open only while the switch is on. */
export function createPhoneAttach(deps: {
  file: string;
  /** Opens the socket (`listenRemote`); rejects when it can't, e.g. a bean-core already serves it. */
  listen: () => Promise<{ close: () => void }>;
}) {
  let on = loadPhoneAttach(deps.file);
  let server: { close: () => void } | undefined;
  let problem: string | undefined;
  let quit = false;
  const close = (): void => { server?.close(); server = undefined; };
  const apply = async (): Promise<void> => {
    problem = undefined;
    if (!on) { close(); return; }
    if (server) return;
    try { server = await deps.listen(); } catch (err) { problem = err instanceof Error ? err.message : String(err); }
    if (quit) close();
  };
  // One change at a time: opening is async, and a quick off must not miss a socket still opening.
  let last: Promise<unknown> = apply();
  return {
    /** Settled: the state read waits for an open still on its way. */
    state: async (): Promise<{ on: boolean; problem?: string }> => {
      await last;
      return { on, ...(problem !== undefined ? { problem } : {}) };
    },
    set: (next: boolean): Promise<void> => {
      const change = last.then(async () => {
        mkdirSync(dirname(deps.file), { recursive: true });
        writeFileSync(deps.file, JSON.stringify({ on: next }), "utf8");
        on = next;
        await apply();
      });
      last = change.catch(() => {});
      return change;
    },
    /** Bean quits or relaunches; the switch stays as saved. */
    close: (): void => { quit = true; close(); },
  };
}
