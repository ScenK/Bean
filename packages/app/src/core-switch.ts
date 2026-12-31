import type { BusyItem } from "@bean/host";
import type { ChatClose } from "./chat-close.js";
import type { CoreSwitchOutcome } from "./channels.js";

/** How long a chat window that is still loading gets to claim the review waiting for it. */
export const REVIEW_CLAIM_MS = 10_000;

export interface ReviewWindow { close: () => void; destroy: () => void }

export interface CoreSwitchDeps<W> {
  /** What leaving the local core stops right now; undefined = a remote or no core, which goes on without this shell. */
  busy: () => BusyItem[] | undefined;
  label: (id: string) => string;
  selected: () => string | null;
  /** While on, nothing new starts from other devices: it would end unasked once the switch is saved. */
  fence: (on: boolean) => void;
  /** Selects a core and saves the choice; a failed save rejects with the selection put back. */
  select: (id: string | null) => Promise<void>;
  chat: () => ChatClose<W> | undefined;
  /** Opens a chat window that stays hidden until its card is up. */
  openForReview: () => ReviewWindow | undefined;
  /** Brings the chat window forward: the user picked a core while a switch waits on its card. */
  front: () => void;
  restart: () => void;
  failed: (err: unknown) => void;
  quitting: () => boolean;
}

interface Switch {
  id: string;
  to: string;
  before: string | null;
  reviewed: BusyItem[];
  outcome: Promise<CoreSwitchOutcome>;
  resolve: (o: CoreSwitchOutcome) => void;
  /** Set while the review waits for a loading window to claim it. */
  unclaimed?: ReturnType<typeof setTimeout>;
  /** The window this review opened, until the user brings it up themselves. */
  opened?: ReviewWindow;
  saved?: Promise<boolean>;
}

/** What leaving this Mac's core ends for its other devices (#1977), added to its work: a line per device here now, and one per
 * off-the-record chat, a lost device's too. A chat's own running work is not listed beside it. For a switch only, never an update's busy list. */
export function withDevices(
  busy: readonly BusyItem[], devices: readonly { id: string; name: string; connected: boolean }[],
  privates: readonly { chatId: string; owner: string; name: string; work: string }[],
): BusyItem[] {
  const said = new Set(privates.map((p) => `(private, on ${p.work})`));
  return [
    ...busy.filter((b) => b.kind !== "chat" || !said.has(b.name)),
    ...devices.filter((d) => d.connected).map((d) => ({ kind: "device", name: d.name, ids: [d.id] })),
    ...privates.map((p) => ({ kind: "private", name: p.name, ids: [`private:${p.chatId}`] })),
  ];
}

/** A device that only connected since isn't worth asking again. */
const arrived = (reviewed: readonly BusyItem[], now: readonly BusyItem[]): boolean => {
  const seen = new Set(reviewed.flatMap((b) => b.ids));
  return now.some((b) => b.kind !== "device" && b.ids.some((id) => !seen.has(id)));
};

/** A core switch, one at a time. It waits for the chat window to close through its Keep/Stop review; a busy
 * local core with no chat window gets one opened for the review, which is stored here until that window's
 * page has mounted and claims it (its own first navigation would call off a request sent earlier). The
 * new selection is saved before anything stops, and put back when the switch is called off. Anything
 * but the user's Stop & switch — a crash, a close, no claim in time — keeps the core. */
export function createCoreSwitch<W>(deps: CoreSwitchDeps<W>) {
  let cur: Switch | undefined;

  const settle = (sw: Switch, outcome: CoreSwitchOutcome): void => {
    if (cur !== sw) return;
    cur = undefined;
    clearTimeout(sw.unclaimed);
    sw.resolve(outcome);
    if (outcome === "restarting") return;
    deps.fence(false);
    if (outcome === "failed") deps.chat()?.abandon();
    else void sw.saved?.then((ok) => (ok ? deps.select(sw.before) : undefined)).catch(deps.failed);
    if (sw.unclaimed !== undefined) sw.opened?.destroy(); else sw.opened?.close();
  };
  const persist = (sw: Switch): Promise<boolean> => {
    if (sw.saved) return sw.saved;
    deps.fence(true);
    return sw.saved = deps.select(sw.id).then(() => true, (err: unknown) => {
      settle(sw, "failed");
      deps.failed(err);
      return false;
    });
  };
  const finish = async (sw: Switch): Promise<void> => {
    if (cur !== sw || !(await persist(sw)) || cur !== sw) return;
    settle(sw, "restarting");
    deps.restart();
  };
  const review = (sw: Switch, chat: ChatClose<W>): void => {
    chat.request("review", { run: () => void finish(sw), kept: () => settle(sw, "kept") },
      deps.busy() && { items: sw.reviewed, to: sw.to });
  };
  const start = (sw: Switch): void => {
    const chat = deps.chat();
    // A close already committed isn't this switch's: look again once that window is gone.
    if (chat?.closing()) { chat.onSettled(() => { if (cur === sw) start(sw); }); return; }
    sw.reviewed = deps.busy() ?? [];
    if (chat?.mounted()) { review(sw, chat); return; }
    if (!chat) {
      if (sw.reviewed.length === 0) { void finish(sw); return; }
      sw.opened = deps.openForReview();
      if (!sw.opened) { settle(sw, "kept"); return; }
    }
    sw.unclaimed = setTimeout(() => settle(sw, "kept"), REVIEW_CLAIM_MS);
    deps.chat()?.onSettled(() => { if (sw.unclaimed !== undefined) settle(sw, "kept"); });
  };

  return {
    to(id: string): Promise<CoreSwitchOutcome> {
      if (cur) {
        if (deps.chat()?.reviewing()) deps.front();
        return cur.outcome;
      }
      let resolve!: Switch["resolve"];
      const outcome = new Promise<CoreSwitchOutcome>((r) => { resolve = r; });
      const sw: Switch = cur = { id, to: deps.label(id), before: deps.selected(), reviewed: [], outcome, resolve };
      start(sw);
      return outcome;
    },
    /** The chat page mounted and listens: it takes the review waiting for it, if any. */
    claim(sender: W): void {
      const chat = deps.chat();
      if (!chat?.mount(sender) || cur?.unclaimed === undefined) return;
      if (deps.quitting()) { settle(cur, "kept"); return; }
      clearTimeout(cur.unclaimed);
      cur.unclaimed = undefined;
      review(cur, chat);
    },
    /** Before the renderer stops or closes anything for `requestId`: false = don't — work the user hasn't
     * seen arrived (a new review is on its way), or the selection couldn't be saved. */
    async approve(sender: W, requestId: unknown): Promise<boolean> {
      const sw = cur;
      const chat = deps.chat();
      if (!sw || !chat?.answersReview(sender, requestId)) return true; // not a switch's: chat-close judges it
      const now = deps.busy();
      if (!sw.saved && now && arrived(sw.reviewed, now)) {
        sw.reviewed = now;
        chat.reviewAgain({ items: now, to: sw.to });
        return false;
      }
      return (await persist(sw)) && cur === sw;
    },
    /** The user brought the chat window up themselves: it stays after Keep working. */
    summoned(): void { if (cur) cur.opened = undefined; },
  };
}
