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
  /** The text its prompt input was posted with, on a card that has one. */
  prompt?: string;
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
  /** What a late submit typed over the card's prompt: undefined when there's nothing to give back (no prompt
   * input, blank or unedited text, another conversation or kind). */
  typedOver(id: string, conversationId: string, kind: CardRecordKind, text: unknown): string | undefined;
  /** True = the card now shows expired, with `typed` as its prompt when given. On an expired card it only
   * retries a failed edit. The first typed text keeps the card: any other gets false. Never rejects. */
  expire(id: string, typed?: string): Promise<boolean>;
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
  /** Replaces the prompt on the expired card. */
  typed?: string;
  /** Undefined until posted. */
  activityId?: string;
  editing?: Promise<boolean>;
}

interface Settled extends Partial<Pick<OpenCard, "conversationId" | "kind" | "prompt">> {
  state: "answered" | "expired";
}

export function createOpenCards(deps: {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => () => void;
  expiredCard: (card: object, prompt?: string) => object;
  record: (c: Pick<OpenCard, "conversationId" | "kind" | "name">, state: "pending" | "expired") => void;
  log: (err: unknown) => void;
}): OpenCards {
  /** Open cards, and expired ones whose edit hasn't gone through. */
  const held = new Map<string, Held>();
  // shortcut: one short id per card (and an expired one's prompt) until the bot restarts, prune when a bot posts millions.
  const settled = new Map<string, Settled>();

  const attempt = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      deps.log(err);
    }
  };
  const draw = async (c: Held, activityId: string): Promise<boolean> => {
    let shown: string | undefined;
    try {
      // Again when a late submit's text arrived while the edit was in flight.
      do {
        shown = c.typed;
        await c.update(activityId, deps.expiredCard(c.card, shown));
      } while (c.typed !== shown);
    } catch (err) {
      deps.log(err);
      return false;
    }
    held.delete(c.id);
    settled.set(c.id, { state: "expired", conversationId: c.conversationId, kind: c.kind, prompt: shown ?? c.prompt });
    return true;
  };
  const edit = (c: Held): Promise<boolean> => {
    if (!c.activityId) return Promise.resolve(false);
    c.editing ??= draw(c, c.activityId).finally(() => { c.editing = undefined; });
    return c.editing;
  };
  const expire = async (id: string, typed?: string): Promise<boolean> => {
    const c = held.get(id);
    if (!c) return typed === undefined && settled.get(id)?.state === "expired";
    if (typed !== undefined) c.typed ??= typed;
    if (!c.expired) {
      c.expired = true;
      c.stop();
      attempt(c.drop);
      // Not posted yet: `posted` records and edits.
      if (c.activityId !== undefined) attempt(() => deps.record(c, "expired"));
    }
    return (await edit(c)) && (typed === undefined || c.typed === typed);
  };
  const state = (id: string): CardState => {
    const c = held.get(id);
    if (!c) return settled.get(id)?.state ?? "unknown";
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
      settled.set(id, { state: "answered" });
    },
    typedOver(id, conversationId, kind, text) {
      const c = held.get(id) ?? settled.get(id);
      const typed = typeof text === "string" ? text.trim() : "";
      if (!typed || c?.prompt === undefined || c.conversationId !== conversationId || c.kind !== kind) return undefined;
      return typed === c.prompt.trim() ? undefined : typed;
    },
    expire,
    state,
    matches(id, conversationId, kind) {
      const c = held.get(id);
      return !c || (c.conversationId === conversationId && c.kind === kind);
    },
  };
}
