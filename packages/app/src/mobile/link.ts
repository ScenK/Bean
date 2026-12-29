import type { SshChild } from "../remote-core.js";

// The native half of the connection (ios/Bean/WebShell.swift): it runs `bean-core attach` over SSH and
// hands whole frames across as strings. One "child" per connection attempt, like the desktop's ssh.

/** Page → native. `id` = the connection attempt, so a late event of a dropped one is ignored. */
export type ToNative = { type: "open" | "close"; id: number } | { type: "frame"; id: number; body: string }
  | { type: "status"; state: string; message?: string };
/** Native → page. */
export type FromNative = { type: "frame"; id: number; body: string } | { type: "closed"; id: number; why?: string };

export function createLink(post: (m: ToNative) => void): { spawn: () => SshChild; receive: (m: FromNative) => void } {
  type Fn = (arg?: unknown) => void;
  let nextId = 1;
  let current: { id: number; frame: Fn; stderr: Fn; close: Fn } | undefined;
  const spawn = (): SshChild => {
    const id = nextId++;
    const on: Record<string, Fn> = {};
    const stream = (key: string) => ({ on: (e: string, fn: Fn) => { if (e === "data") on[key] = fn; } });
    current = { id, frame: (b) => on.stdout?.(b), stderr: (s) => on.stderr?.(s), close: () => on.close?.() };
    post({ type: "open", id });
    return {
      stdin: { write: (body: string) => post({ type: "frame", id, body }), end: () => {}, on: () => {} },
      stdout: stream("stdout"),
      stderr: stream("stderr"),
      on: (e: string, fn: Fn) => { on[e] = fn; },
      kill: () => post({ type: "close", id }),
    } as unknown as SshChild; // the part of a child process createRemoteCore uses, with string frames
  };
  return {
    spawn,
    receive: (m) => {
      if (!current || m.id !== current.id) return;
      if (m.type === "frame") { current.frame(m.body); return; }
      const c = current;
      current = undefined;
      if (m.why) c.stderr(m.why);
      c.close();
    },
  };
}
