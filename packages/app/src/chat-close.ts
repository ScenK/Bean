import type { ChatCloseMode, ChatCloseRequest } from "./channels.js";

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
 * `hideChat` — a window still loading (`show: false`) isn't tucked. */
export function createChatClose<W>(win: W, deps: ChatCloseDeps) {
  let active: ChatCloseRequest | undefined;
  let nextId = 0;
  let allowed = false;
  let tucked = false;
  // A core switch or a remote/local quit waiting on this window's close; Keep working calls it off.
  let after: { run: () => void; kept?: () => void } | undefined;
  const answer = (sender: W | null | undefined, requestId: unknown, modes: readonly ChatCloseMode[]): boolean =>
    sender === win && active !== undefined && requestId === active.requestId && modes.includes(active.mode);
  const keptAfter = (): void => {
    const k = after?.kept;
    after = undefined;
    k?.();
  };
  return {
    tucked: (): boolean => tucked,
    allowed: (): boolean => allowed,
    /** A close of `mode`; `then` waits on the window actually closing (superseding an older wait). */
    request(mode: ChatCloseMode, then?: { run: () => void; kept?: () => void }): void {
      if (then) {
        keptAfter();
        after = then;
      }
      if (active && RANK[active.mode] >= RANK[mode]) return;
      active = { mode, requestId: ++nextId };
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
      if (active?.mode === "tuck") active = undefined;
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
      tucked = false;
      deps.show();
    },
    allowClose(sender: W | null | undefined, requestId: unknown): void {
      if (!answer(sender, requestId, ["tuck", "review", "quit"])) return;
      active = undefined;
      allowed = true;
      deps.close();
    },
    kept(sender: W | null | undefined, requestId: unknown): void {
      if (!answer(sender, requestId, ["review"])) return;
      active = undefined;
      keptAfter();
    },
    /** The renderer reloaded: whatever it was answering is gone with the old page. */
    navigated(): void { active = undefined; },
    /** `closed`: a waiting switch/quit runs only for a close the renderer approved (or a quit). */
    closed(): void {
      active = undefined;
      if (allowed || deps.quitting()) {
        const run = after?.run;
        after = undefined;
        run?.();
      } else keptAfter();
    },
    /** `render-process-gone`: a crash is never Stop/Switch consent — the waiting switch is kept, the
     * window destroyed (its `closed` cleanup stops the chats' work) and a bubble says so. */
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
