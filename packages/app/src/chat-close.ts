import type { ChatCloseHost, ChatCloseMode, ChatCloseRequest } from "./channels.js";

const RANK: Record<ChatCloseMode, number> = { tuck: 0, review: 1, quit: 2 };

export interface ChatCloseDeps {
  send: (req: ChatCloseRequest) => void;
  hide: () => void;
  show: () => void;
  /** Re-issue the native close; it passes through now (`allowed`). */
  close: () => void;
  destroy: () => void;
  /** The renderer died: the sticky "closed unexpectedly" bubble. */
  crashed: () => void;
  quitting: () => boolean;
}

/** One chat window's close requests, in main. Only the newest request's id is answered, only from
 * `win`'s own renderer, and only by a reply its mode permits: `quit` supersedes `review`, `review`
 * supersedes `tuck`, a repeat of the outstanding mode coalesces, and a re-summon cancels a `tuck` so a
 * late `hideChat` can't re-hide a window the user just brought back. `tucked` is set only by a
 * `hideChat` — a window still loading (`show: false`) isn't tucked. Before its close-time memory the
 * renderer `claim`s the close: from then on it's committed — no re-summon or newer request can call
 * it off, so a chat whose memory was handed off never stays open. */
export function createChatClose<W>(win: W, deps: ChatCloseDeps) {
  let active: ChatCloseRequest | undefined;
  let nextId = 0;
  let allowed = false;
  let tucked = false;
  let claimed = false;
  // The renderer put the Keep/Stop card up for the current request: the user is deciding.
  let reviewing = false;
  // The page listens for requests (it said so on mount).
  let mounted = false;
  let settled: Array<() => void> = [];
  // A core switch or a remote/local quit waiting on this window's close; Keep working calls it off.
  let after: { run: () => void; kept?: () => void } | undefined;
  const answer = (sender: W | null | undefined, requestId: unknown, modes: readonly ChatCloseMode[]): boolean =>
    sender === win && active !== undefined && requestId === active.requestId && modes.includes(active.mode);
  const keptAfter = (): void => {
    const k = after?.kept;
    after = undefined;
    k?.();
  };
  const runSettled = (): void => {
    const fns = settled;
    settled = [];
    for (const fn of fns) fn();
  };
  return {
    tucked: (): boolean => tucked,
    reviewing: (): boolean => reviewing,
    allowed: (): boolean => allowed,
    mounted: (): boolean => mounted,
    mount(sender: W | null | undefined): boolean {
      if (sender !== win) return false;
      return mounted = true;
    },
    /** Committed to closing: nothing new may wait on it. */
    closing: (): boolean => claimed || allowed,
    /** Once, when the window is gone, or a reload undid its committed close. */
    onSettled: (fn: () => void): void => { settled.push(fn); },
    answersReview: (sender: W | null | undefined, requestId: unknown): boolean => answer(sender, requestId, ["review"]),
    /** A close of `mode`; `then` waits on the window actually closing (superseding an older wait). */
    request(mode: ChatCloseMode, then?: { run: () => void; kept?: () => void }, host?: ChatCloseHost): void {
      // A weaker close than the one in flight is refused outright (its own wait is off).
      if (active && RANK[active.mode] > RANK[mode]) { then?.kept?.(); return; }
      if (then) {
        keptAfter();
        after = then;
      }
      if (active && (claimed || active.mode === mode)) return;
      active = { mode, requestId: ++nextId, ...(host ? { host } : {}) };
      reviewing = false;
      deps.send(active);
    },
    /** The same review with a new list, under a new id: what waits on it goes on waiting. */
    reviewAgain(host: ChatCloseHost): void {
      active = { mode: "review", requestId: ++nextId, host };
      reviewing = false;
      deps.send(active);
    },
    /** The native close event: true = hold the window open (prevent it) for the renderer's answer. */
    onNativeClose(): boolean {
      if (deps.quitting() || allowed) return false;
      this.request("tuck");
      return true;
    },
    /** Brought back by the user: shows a tucked window; an outstanding tuck is off. Returns whether it was tucked. */
    summon(): boolean {
      if (active?.mode === "tuck" && !claimed) active = undefined;
      const was = tucked;
      tucked = false;
      if (was) deps.show();
      return was;
    },
    hideChat(sender: W | null | undefined, requestId: unknown): void {
      if (deps.quitting() || !answer(sender, requestId, ["tuck"])) return;
      active = undefined;
      tucked = true;
      deps.hide();
    },
    showChatForReview(sender: W | null | undefined, requestId: unknown): void {
      if (deps.quitting() || !answer(sender, requestId, ["review"])) return;
      reviewing = true;
      tucked = false;
      deps.show();
    },
    /** The renderer is about to send close-time memory and close: true = go ahead, committed. */
    claim(sender: W | null | undefined, requestId: unknown): boolean {
      if (!answer(sender, requestId, ["tuck", "review", "quit"])) return false;
      claimed = true;
      reviewing = false;
      return true;
    },
    allowClose(sender: W | null | undefined, requestId: unknown): void {
      if (!answer(sender, requestId, ["tuck", "review", "quit"])) return;
      active = undefined;
      allowed = true;
      deps.close();
    },
    /** Stop & close on the card: the user chose, so the stop and close that follow (which can hang on a
     * disconnected core) no longer count as the user deciding. */
    stopping(sender: W | null | undefined, requestId: unknown): void {
      if (answer(sender, requestId, ["review"])) reviewing = false;
    },
    kept(sender: W | null | undefined, requestId: unknown): void {
      if (answer(sender, requestId, ["review"])) this.abandon();
    },
    /** The outstanding review is off, and so is what waits on it. */
    abandon(): void {
      active = undefined;
      reviewing = false;
      keptAfter();
    },
    /** The renderer reloaded: whatever it was answering is gone with the old page — a switch or quit
     * waiting on it too (a later ordinary close must not carry it out). */
    navigated(): void {
      const undone = claimed;
      active = undefined;
      claimed = false;
      reviewing = false;
      mounted = false;
      if (!allowed) keptAfter();
      if (undone) runSettled();
    },
    /** `closed`: a waiting switch/quit runs only for a close the renderer approved (or a quit). */
    closed(): void {
      active = undefined;
      if (allowed || deps.quitting()) {
        const run = after?.run;
        after = undefined;
        run?.();
      } else keptAfter();
      runSettled();
    },
    /** `render-process-gone`: a crash is never Stop/Switch consent — the waiting switch is kept, the
     * window destroyed (its `closed` cleanup lets go of its chats, whose work goes on in the core) and a bubble says so. */
    renderGone(reason: string): void {
      if (deps.quitting() || reason === "clean-exit") return;
      if (!allowed) keptAfter();
      active = undefined;
      deps.destroy();
      deps.crashed();
    },
  };
}

export type ChatClose<W> = ReturnType<typeof createChatClose<W>>;
