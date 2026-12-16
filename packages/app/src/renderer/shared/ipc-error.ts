/** The host's message without Electron's "Error invoking remote method" wrapper. Lives here, not in
 * RoutineBuilder, so a window's bundle doesn't pull in the Sprout builder to show an error. */
export function ipcErrorMessage(e: unknown): string | undefined {
  if (!(e instanceof Error)) return undefined;
  const m = /^Error invoking remote method '[^']*': (?:Error: )?([\s\S]*)$/.exec(e.message);
  return m ? m[1] : e.message;
}
