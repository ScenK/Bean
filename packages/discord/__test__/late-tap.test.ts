import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CARD_EXPIRY_MS, CARD_USED, createOpenCards, type CardState } from "@bean/core";
import { discordCards } from "../src/components.js";
import { answerLateTap, lateAnswer, redrawCard, submitEdit } from "../src/late-tap.js";

const RESTARTED = "I restarted after posting this. Ask me again if you still want it.";
const card = (prompt: string): object => ({ embeds: [{ title: "Bean proposes a delegate run", description: prompt }], components: [{ type: 1 }] });

/** The real tracker with one open card, and a clock to run past its deadline. */
function openCard() {
  let now = 0;
  const cards = createOpenCards({
    now: () => now, setTimer: () => () => {}, expiredCard: discordCards.expiredCard, record: () => {}, log: () => {},
  });
  cards.open({ id: "c", conversationId: "ch", kind: "delegate", card: card("old"), drop: () => {}, update: async () => {} });
  return {
    cards: { cardState: cards.state, cardRendered: cards.rendered, cardDeadline: cards.deadline },
    expire: () => { now += CARD_EXPIRY_MS + 1; }, answer: () => cards.answer("c"),
  };
}

const tapOn = (prompt = "old") => ({
  message: { id: "m", embeds: [{ toJSON: () => (card(prompt) as { embeds: object[] }).embeds[0]! }] },
  deferUpdate: vi.fn(async () => {}), update: vi.fn(async (_: object) => {}), editReply: vi.fn(async (_: object) => {}),
  reply: vi.fn(async (_: object) => {}), followUp: vi.fn(async (_: object) => {}),
});
const expired = (lastLine?: string): object => discordCards.expiredCard(card("old"), lastLine);

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

test.each<[CardState, string, object | undefined]>([
  ...["confirm", "cli", "delegate-edit"].flatMap((control): [CardState, string, object | undefined][] => [
    ["open", control, undefined],
    ["expired", control, { settle: {} }],
    ["unknown", control, { settle: { lastLine: RESTARTED } }],
    ["answered", control, { say: CARD_USED }],
  ]),
  ["open", "delegate-editsubmit", undefined],
  ["expired", "delegate-editsubmit", { settle: {}, say: "This card expired while you were editing. Here's your text:" }],
  ["unknown", "live-editsubmit", { settle: { lastLine: RESTARTED }, say: "I restarted while this card was open. Here's your text:" }],
  ["answered", "live-editsubmit", { say: "This card was used while you were editing. Here's your text:" }],
  // Not a confirm card's control: its id is a run, session, note or reminder the tracker never knew.
  ["unknown", "cancel-run", undefined],
  ["unknown", "resume-live", undefined],
  ["unknown", "restore-note", undefined],
  ["unknown", "cancel-reminder", undefined],
])("a card that is %s, control %s", (state, control, want) => {
  expect(lateAnswer(state, control)).toEqual(want);
});

test("a late tap settles the tapped message; a failed edit is only logged", async () => {
  const forget = vi.fn();
  const tap = tapOn();
  await answerLateTap(tap, lateAnswer("unknown", "cli")!, forget);
  expect(tap.update.mock.calls).toEqual([[expired(RESTARTED)]]);
  expect(forget).toHaveBeenCalledWith("m");
  expect(tap.reply).not.toHaveBeenCalled();
  tap.update.mockRejectedValueOnce(new Error("gone"));
  await answerLateTap(tap, lateAnswer("expired", "cli")!, forget);
  expect(console.error).toHaveBeenCalledOnce();
});

test("a tap on a used card gets a private line and leaves the card alone", async () => {
  const forget = vi.fn();
  const tap = tapOn();
  await answerLateTap(tap, lateAnswer("answered", "confirm")!, forget);
  expect(tap.reply.mock.calls).toEqual([[{ content: CARD_USED, ephemeral: true }]]);
  expect(tap.update).not.toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();
});

test.each(["live-cli", "live-mode"])("%s: a card that expires while its redraw is built isn't drawn", async () => {
  const t = openCard();
  const draw = vi.fn(async (_: object) => {});
  expect(await redrawCard(t.cards, "c", async () => card("new"), draw)).toBe(true);
  expect(draw.mock.calls).toEqual([[discordCards.withDeadline(card("new"), CARD_EXPIRY_MS)]]);
  expect(await redrawCard(t.cards, "c", async () => { t.expire(); return card("newer"); }, draw)).toBe(false);
  expect(draw).toHaveBeenCalledOnce();
});

test.each(["delegate-editsubmit", "live-editsubmit"])("%s in time: applied and redrawn, nothing said", async (action) => {
  const t = openCard();
  const tap = tapOn();
  await submitEdit(t.cards, tap, { action, id: "c", text: "new" }, () => async () => card("new"), vi.fn());
  expect(tap.deferUpdate).toHaveBeenCalledOnce();
  expect(tap.editReply.mock.calls).toEqual([[discordCards.withDeadline(card("new"), CARD_EXPIRY_MS)]]);
  expect(tap.followUp).not.toHaveBeenCalled();
});

test.each(["delegate-editsubmit", "live-editsubmit"])("%s: a card that expires during the redraw's last await shows expired and the text comes back", async (action) => {
  const t = openCard();
  const tap = tapOn();
  const forget = vi.fn();
  await submitEdit(t.cards, tap, { action, id: "c", text: "new" }, () => async () => { t.expire(); return card("new"); }, forget);
  expect(tap.editReply.mock.calls).toEqual([[expired()]]);
  expect(forget).toHaveBeenCalledWith("m");
  expect(tap.followUp.mock.calls).toEqual([[{
    content: "This card expired while you were editing. Here's your text:", ephemeral: true, embeds: [{ description: "new" }],
  }]]);
});

test("a late submit is acknowledged once and 4,000 characters come back even when the card update fails", async () => {
  const t = openCard();
  t.expire();
  const tap = tapOn();
  tap.editReply.mockRejectedValueOnce(new Error("gone"));
  const apply = vi.fn();
  const text = "x".repeat(4000);
  await submitEdit(t.cards, tap, { action: "delegate-editsubmit", id: "c", text }, apply, vi.fn());
  expect(apply).not.toHaveBeenCalled();
  expect(tap.deferUpdate).toHaveBeenCalledOnce();
  expect(tap.update).not.toHaveBeenCalled();
  expect(tap.reply).not.toHaveBeenCalled();
  expect(tap.followUp.mock.calls).toEqual([[expect.objectContaining({ ephemeral: true, embeds: [{ description: text }] })]]);
});

test("a submit on a used card, or with nothing to edit here, leaves the card alone and returns the text", async () => {
  const t = openCard();
  const tap = tapOn();
  await submitEdit(t.cards, tap, { action: "live-editsubmit", id: "c", text: "mine" }, () => undefined, vi.fn());
  t.answer();
  await submitEdit(t.cards, tap, { action: "live-editsubmit", id: "c", text: "mine" }, vi.fn(), vi.fn());
  expect(tap.editReply).not.toHaveBeenCalled();
  expect(tap.followUp.mock.calls.map(([m]) => m)).toEqual([
    expect.objectContaining({ content: expect.stringContaining("edit not applied"), embeds: [{ description: "mine" }] }),
    expect.objectContaining({ content: expect.stringContaining("was used while you were editing"), embeds: [{ description: "mine" }] }),
  ]);
});
