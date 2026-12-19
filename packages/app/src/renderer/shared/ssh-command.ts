// Renderer-safe: no node imports.

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** A command to run on a remote core's machine as one line for a terminal here (#1534): `ssh -t` to the
 * core's host and, for a container core, `docker exec -it` into it. Every value is single-quoted for
 * the local shell, and the container's command again for the remote one. */
export function sshCommand(target: { host: string; container?: string }, command: string): string {
  const remote = target.container ? `docker exec -it ${quote(target.container)} sh -c ${quote(command)}` : command;
  return `ssh -t -- ${quote(target.host)} ${quote(remote)}`;
}
