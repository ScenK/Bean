import type { CardRecordKind } from "../card-record.js";

/** How long a confirm card can be answered — the proposal stores' expiry. */
export const CARD_EXPIRY_MS = 10 * 60_000;

export type CardState = "open" | "answered" | "expired" | "unknown";

export interface OpenCard {
  id: string;
  conversationId: string;
  kind: CardRecordKind;
  name?: string;
  /** The card as last drawn. */
  card: object;
  /** Removes the proposal from its store. */
  drop: () => void;
  update: (activityId: string, card: object) => Promise<void>;
}

/** One bot's confirm cards (#1720), in memory only: an unanswered one changes to expired at its deadline,
 * and a late tap learns why it came too late. A card moves open → answered or open → expired, once. */
export interface OpenCards {
  /** Right after the store's add, before the card is drawn: starts the timer. Returns the deadline (epoch ms). */
  open(c: OpenCard): number;
  /** Until when the card can be answered (epoch ms); it never moves. Undefined unless the card is open. */
  deadline(id: string): number | undefined;
  /** The post went through: records `pending`. An empty activity id means the card can't be edited. */
  posted(id: string, activityId: string): void;
  /** A redraw is about to be sent. False = the card isn't open, so don't draw it. */
  rendered(id: string, card: object): boolean;
  /** In the same synchronous step as the claim. */
  answer(id: string): void;
  /** True = the card now shows expired. On an expired card it only retries a failed edit. Never rejects. */
  expire(id: string): Promise<boolean>;
  /** An open card past its deadline reads as expired, and starts expiring. */
  state(id: string): CardState;
  /** False = the card belongs to another conversation or is another kind. A settled card keeps only its id
   * and state, and nothing can change it any more, so it always matches. */
  matches(id: string, conversationId: string, kind: CardRecordKind): boolean;
}

interface Held extends OpenCard {
  deadline: number;
  stop: () => void;
  expired: boolean;
  /** Undefined until posted. */
  activityId?: string;
  editing?: Promise<boolean>;
}

export function createOpenCards(deps: {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => () => void;
  expiredCard: (card: object) => object;
  record: (c: Pick<OpenCard, "conversationId" | "kind" | "name">, state: "pending" | "expired") => void;
  log: (err: unknown) => void;
}): OpenCards {
  /** Open cards, and expired ones whose edit hasn't gone through. */
  const held = new Map<string, Held>();
  // shortcut: one short id per card until the bot restarts, prune when a bot posts millions.
  const settled = new Map<string, "answered" | "expired">();

  const attempt = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      deps.log(err);
    }
  };
  const draw = async (c: Held, activityId: string): Promise<boolean> => {
    try {
      await c.update(activityId, deps.expiredCard(c.card));
    } catch (err) {
      deps.log(err);
      return false;
    }
    held.delete(c.id);
    settled.set(c.id, "expired");
    return true;
  };
  const edit = (c: Held): Promise<boolean> => {
    if (!c.activityId) return Promise.resolve(false);
    c.editing ??= draw(c, c.activityId).finally(() => { c.editing = undefined; });
    return c.editing;
  };
  const expire = (id: string): Promise<boolean> => {
    const c = held.get(id);
    if (!c) return Promise.resolve(settled.get(id) === "expired");
    if (!c.expired) {
      c.expired = true;
      c.stop();
      attempt(c.drop);
      // Not posted yet: `posted` records and edits.
      if (c.activityId !== undefined) attempt(() => deps.record(c, "expired"));
    }
    return edit(c);
  };
  const state = (id: string): CardState => {
    const c = held.get(id);
    if (!c) return settled.get(id) ?? "unknown";
    if (!c.expired && deps.now() > c.deadline) void expire(id);
    return c.expired ? "expired" : "open";
  };

  return {
    open(c) {
      const deadline = deps.now() + CARD_EXPIRY_MS;
      held.set(c.id, { ...c, expired: false, deadline, stop: deps.setTimer(() => { void expire(c.id); }, CARD_EXPIRY_MS) });
      return deadline;
    },
    deadline: (id) => (state(id) === "open" ? held.get(id)?.deadline : undefined),
    posted(id, activityId) {
      const c = held.get(id);
      if (!c) return; // answered while it was posting
      c.activityId = activityId;
      attempt(() => deps.record(c, "pending"));
      if (!c.expired) return;
      attempt(() => deps.record(c, "expired"));
      void edit(c);
    },
    rendered(id, card) {
      const c = held.get(id);
      if (!c || state(id) !== "open") return false;
      c.card = card;
      return true;
    },
    answer(id) {
      const c = held.get(id);
      if (!c || c.expired) return;
      c.stop();
      held.delete(id);
      settled.set(id, "answered");
    },
    expire,
    state,
    matches(id, conversationId, kind) {
      const c = held.get(id);
      return !c || (c.conversationId === conversationId && c.kind === kind);
    },
  };
}
