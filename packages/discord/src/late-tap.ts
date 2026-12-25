import { CARD_USED, type CardState } from "@bean/core";
import { discordCards } from "./components.js";

/** Every control on a confirm card, plus its two edit windows' submits: what a dead card answers here
 * (#1721). Any other control (Cancel run, Continue live, Restore, reminders…) passes through. */
export const CONFIRM_CONTROLS: ReadonlySet<string> = new Set([
  "project", "skill", "cli", "model", "delegate-edit", "delegate-editsubmit", "confirm", "cancel-proposal",
  "live-project", "live-skill", "live-cli", "live-model", "live-edit", "live-editsubmit", "live-mode", "start-live", "cancel-live",
  "save-skill", "cancel-skill",
  "run-todo", "queue-todo", "cancel-todo",
  "run-sprout", "cancel-sprout",
  "save-note", "cancel-note",
  "archive-note", "cancel-archive-note",
  "send-pick", "send-confirm", "send-cancel",
  "toggle-routine", "save-routine", "cancel-routine",
  "confirm-signal", "cancel-signal", "confirm-group-pause", "cancel-group-pause",
]);

const RESTARTED_LINE = "I restarted after posting this. Ask me again if you still want it.";

/** What a control on a card that isn't open gets. */
export interface LateAnswer {
  /** Change the card to expired; `lastLine` replaces its usual closing line. */
  settle?: { lastLine?: string };
  /** A private line. An edit submit's leads the typed text. */
  say?: string;
}

/** Undefined = handle the control as usual. */
export function lateAnswer(state: CardState, action: string): LateAnswer | undefined {
  if (state === "open" || !CONFIRM_CONTROLS.has(action)) return undefined;
  const submit = action.endsWith("-editsubmit");
  if (state === "answered") return { say: submit ? "This card was used while you were editing. Here's your text:" : CARD_USED };
  if (state === "expired") return { settle: {}, ...(submit ? { say: "This card expired while you were editing. Here's your text:" } : {}) };
  return { settle: { lastLine: RESTARTED_LINE }, ...(submit ? { say: "I restarted while this card was open. Here's your text:" } : {}) };
}

/** The part of a discord.js card interaction used here. */
export interface CardTap {
  message: { id: string; embeds: { toJSON(): object }[] };
  deferUpdate(): Promise<unknown>;
  update(card: object): Promise<unknown>;
  editReply(card: object): Promise<unknown>;
  reply(message: object): Promise<unknown>;
  followUp(message: object): Promise<unknown>;
}

export interface CardStates {
  cardState(id: string): CardState;
  cardRendered(id: string, card: object): boolean;
  cardDeadline(id: string): number | undefined;
}

/** Changes the tapped card to expired, from the message itself: after a restart that's the only copy.
 * A failed edit is only logged — the next tap tries again. */
async function settleCard(
  message: CardTap["message"], lastLine: string | undefined, draw: (card: object) => Promise<unknown>, forget: (messageId: string) => void,
): Promise<void> {
  forget(message.id);
  try {
    await draw(discordCards.expiredCard({ embeds: message.embeds.map((e) => e.toJSON()), components: [] }, lastLine));
  } catch (err) {
    console.error("settling an expired card failed:", err);
  }
}

/** Answers a button or picker on a card that isn't open. `forget` drops what's kept for its message. */
export async function answerLateTap(tap: CardTap, late: LateAnswer, forget: (messageId: string) => void): Promise<void> {
  if (late.settle) await settleCard(tap.message, late.settle.lastLine, (c) => tap.update(c), forget);
  else await tap.reply({ content: late.say, ephemeral: true });
}

/** Builds a changed card and draws it with its deadline, unless the card stopped being open meanwhile (false). */
export async function redrawCard(
  cards: CardStates, id: string, build: () => Promise<object>, draw: (card: object) => Promise<unknown>,
): Promise<boolean> {
  const built = await build();
  const deadline = cards.cardDeadline(id);
  if (deadline === undefined) return false;
  const card = discordCards.withDeadline(built, deadline);
  if (!cards.cardRendered(id, card)) return false;
  await draw(card);
  return true;
}

/** An edit window's submit. `apply` stores the text and returns the redraw, or undefined when there is
 * nothing here to edit. Text that wasn't applied always comes back privately. */
export async function submitEdit(
  cards: CardStates, tap: CardTap, edit: { action: string; id: string; text: string },
  apply: () => (() => Promise<object>) | undefined, forget: (messageId: string) => void,
): Promise<void> {
  const giveBack = (lead: string): Promise<unknown> => tap.followUp({
    content: lead, ephemeral: true,
    // A description holds the window's 4,000 characters; a message doesn't. Discord refuses a blank one.
    ...(edit.text.trim() ? { embeds: [{ description: edit.text }] } : {}),
  });
  let late = lateAnswer(cards.cardState(edit.id), edit.action);
  const build = late ? undefined : apply();
  // The only acknowledgement: from here a failed card edit can't take the private reply down with it.
  await tap.deferUpdate();
  if (!late) {
    if (!build) {
      await giveBack("Already started or expired — edit not applied. Here's your text:");
      return;
    }
    if (await redrawCard(cards, edit.id, build, (c) => tap.editReply(c))) return;
    late = lateAnswer(cards.cardState(edit.id), edit.action);
  }
  if (late?.settle) await settleCard(tap.message, late.settle.lastLine, (c) => tap.editReply(c), forget);
  if (late?.say) await giveBack(late.say);
}
