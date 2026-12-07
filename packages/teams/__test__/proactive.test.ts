import { ownerDmRefs } from "@bean/core";
import { describe, expect, test } from "vitest";
import { capturePlace, cardActionOf, isDirect, messageLink, placeOf, proactiveEffects, quoteMessageIdFor, refFor, refScope, sproutSinkRefusal } from "../src/proactive.js";
import { refOf, type ActivitiesFor, type TeamsConversationRef } from "../src/teams-transport.js";

const CHANNEL = "19:abc@thread.tacv2";
const POST = `${CHANNEL};messageid=1700`;
const DM = "a:personal-1";
const refs: Record<string, TeamsConversationRef> = {
  [DM]: { serviceUrl: "https://smba", conversation: { id: DM, conversationType: "personal" } },
  [CHANNEL]: { serviceUrl: "https://smba", conversation: { id: CHANNEL, conversationType: "channel" } },
};

/** Records which service URL and conversation each activity went to. */
function recorder(): { calls: { serviceUrl?: string; conversationId?: string; activity: Record<string, unknown> }[]; cont: ActivitiesFor } {
  const calls: { serviceUrl?: string; conversationId?: string; activity: Record<string, unknown> }[] = [];
  const cont: ActivitiesFor = (serviceUrl, conversationId) => {
    const record = async (activity: Record<string, unknown>) => {
      calls.push({ serviceUrl, conversationId, activity });
      return { id: `act-${calls.length}` };
    };
    return { create: record, update: async (_id, activity) => record(activity) };
  };
  return { calls, cont };
}

test("refFor targets the exact personal conversation", () => {
  expect(refFor(refs, DM)?.conversation?.id).toBe(DM);
  expect(refScope(refFor(refs, DM)!)).toBeUndefined();
});

test("refFor resolves a channel post via its bare channel ref but targets the full post id", () => {
  const ref = refFor(refs, POST);
  expect(ref?.conversation?.id).toBe(POST);
  expect(ref?.serviceUrl).toBe("https://smba");
  expect(refScope(ref!)).toBe(CHANNEL);
  // The stored ref is not mutated: a later digest still posts to the bare channel.
  expect(refs[CHANNEL]?.conversation?.id).toBe(CHANNEL);
});

test("refFor refuses a conversation Bean never saw", () => {
  expect(refFor(refs, "a:stranger")).toBeUndefined();
  expect(refFor(refs, "19:other@thread.tacv2;messageid=1")).toBeUndefined();
});

test("every proactive effect lands in the exact channel post", async () => {
  const { calls, cont } = recorder();
  const fx = proactiveEffects(refFor(refs, POST)!, cont);
  await fx.post("echo");
  await fx.reply("answer");
  expect(await fx.postCard({ type: "AdaptiveCard" })).toBe("act-3");
  await fx.updateCard("act-3", { type: "AdaptiveCard", v: 2 });
  expect(await fx.postStream!("streaming")).toBe("act-5");
  await fx.editStream!("act-5", "streamed");
  fx.sendTyping!();
  await Promise.resolve();
  expect(calls.map((c) => c.conversationId)).toEqual(Array(7).fill(POST));
  expect(calls[0]?.activity).toMatchObject({ type: "message", text: "echo" });
  expect(calls[3]?.activity).toMatchObject({ id: "act-3", conversation: { id: POST } });
  expect(calls[5]?.activity).toMatchObject({ id: "act-5", text: "streamed", conversation: { id: POST } });
  expect(calls[6]?.activity).toMatchObject({ type: "typing" });
});

test("proactive effects for a DM post to that DM", async () => {
  const { calls, cont } = recorder();
  await proactiveEffects(refFor(refs, DM)!, cont).post("hi");
  expect(calls).toMatchObject([{ serviceUrl: "https://smba", conversationId: DM, activity: { type: "message", text: "hi", conversation: { id: DM } } }]);
});

test("each ref posts and edits on its own regional service URL", async () => {
  const { calls, cont } = recorder();
  const amer: TeamsConversationRef = { serviceUrl: "https://smba.trafficmanager.net/amer/", conversation: { id: "a:1", conversationType: "personal" } };
  const emea: TeamsConversationRef = { serviceUrl: "https://smba.trafficmanager.net/emea/", conversation: { id: "a:2", conversationType: "personal" } };
  await proactiveEffects(amer, cont).post("one");
  await proactiveEffects(emea, cont).postCard({ type: "AdaptiveCard" });
  await proactiveEffects(emea, cont).editStream!("act-2", "two");
  expect(calls.map((c) => [c.serviceUrl, c.conversationId])).toEqual([
    ["https://smba.trafficmanager.net/amer/", "a:1"], ["https://smba.trafficmanager.net/emea/", "a:2"], ["https://smba.trafficmanager.net/emea/", "a:2"],
  ]);
});

test("a send failure rejects (so the outbox retries); a ref with no service URL refuses", async () => {
  const failing: ActivitiesFor = () => ({ create: async () => { throw new Error("502"); }, update: async () => { throw new Error("502"); } });
  const fx = proactiveEffects(refs[DM]!, failing);
  await expect(fx.post("x")).rejects.toThrow("502");
  await expect(fx.updateCard("id", {})).rejects.toThrow("502");
  await expect(proactiveEffects({ conversation: { id: DM } }, recorder().cont).post("x")).rejects.toThrow(/serviceUrl/);
});

test("replies to a targeted / pick stay public: no recipient, never the targeted endpoint", async () => {
  const { calls, cont } = recorder();
  const picked = refOf({
    id: "1", serviceUrl: "https://smba", from: { id: "29:u" }, recipient: { id: "28:bean", isTargeted: true },
    conversation: { id: "a:pick", conversationType: "personal" },
  });
  const fx = proactiveEffects(picked, cont);
  await fx.reply("public");
  await fx.postCard({ type: "AdaptiveCard" });
  for (const c of calls) expect(c.activity).not.toHaveProperty("recipient");
  // ...and such a ref is never treated as the owner's DM.
  expect(ownerDmRefs({ "a:pick": picked }, "29:u")).toEqual([]);
  expect(ownerDmRefs({ "a:dm": refOf({ from: { id: "29:u" }, recipient: { id: "28:bean" }, conversation: { id: "a:dm", conversationType: "personal" } }) }, "29:u")).toHaveLength(1);
});

test("a real 1:1 DM is direct; a targeted personal conversation (a / pick in a shared chat) is not", () => {
  const conversation = { id: DM, conversationType: "personal" };
  const dm = { conversation, bot: { id: "28:bean", name: "Bean" } };
  expect(isDirect(dm)).toBe(true);
  expect(placeOf(dm)).toEqual({ kind: "dm", title: "DM" });
  const picked = { conversation, bot: { id: "28:bean", name: "Bean", isTargeted: true } };
  expect(isDirect(picked)).toBe(false);
  expect(placeOf(picked)).toEqual({ kind: "channel", title: "Teams chat" });
  expect(refScope(picked)).toBeUndefined(); // the a: id isn't the shared chat's: unscoped
  // Only a strict true targets: a stray truthy value never demotes a real DM.
  expect(isDirect({ conversation, bot: { id: "28:bean", name: "Bean", isTargeted: "true" } as unknown })).toBe(true);
});

test("capturePlace titles an unnamed group chat with a short id; a named one keeps its name", () => {
  const group = (name?: string) => ({ conversation: { id: "19:abcdef123456@thread.v2", conversationType: "groupChat", name } });
  expect(capturePlace(group())).toEqual({ kind: "channel", title: "Teams chat abcdef12" });
  expect(capturePlace(group("Weekend crew"))).toEqual({ kind: "channel", title: "Weekend crew" });
});

test("cardActionOf (#689): the send card's destination reaches core; direct only for a real DM", () => {
  const act = (conversation: object, recipient: object = {}) => cardActionOf(
    { conversation, recipient, from: { id: "29:u", aadObjectId: "aad", name: "Scen" } } as never,
    { beanAction: "send-confirm", proposalId: "send-1", destination: "3", injected: "x" },
  );
  const dm = act({ id: DM, conversationType: "personal" });
  expect(dm).toMatchObject({ direct: true, fromAltId: "aad", value: { beanAction: "send-confirm", proposalId: "send-1", destination: "3" } });
  expect(JSON.stringify(dm.value)).not.toContain("injected");
  expect(act({ id: "a:pick", conversationType: "personal" }, { isTargeted: true }).direct).toBe(false);
  expect(act({ id: "19:g@thread.v2", conversationType: "groupChat" }).direct).toBe(false);
  expect(act({ id: CHANNEL, conversationType: "channel" })).toMatchObject({ direct: false, scopeId: CHANNEL });
});

test("messageLink opens a chat message with chat context, and a channel message under its root post", () => {
  const chat = encodeURIComponent('{"contextType":"chat"}');
  expect(messageLink({ id: "19:chat@thread.v2", conversationType: "groupChat" }, "171"))
    .toBe(`https://teams.microsoft.com/l/message/19:chat@thread.v2/171?context=${chat}`);
  expect(messageLink({ id: "19:a_b@unq.gbl.spaces" }, "171"))
    .toBe(`https://teams.microsoft.com/l/message/19:a_b@unq.gbl.spaces/171?context=${chat}`);
  const team = { tenant: { id: "t1" }, team: { aadGroupId: "g1" } };
  expect(messageLink({ id: "19:ch@thread.tacv2;messageid=100", conversationType: "channel" }, "171", team))
    .toBe("https://teams.microsoft.com/l/message/19:ch@thread.tacv2/171?tenantId=t1&groupId=g1&parentMessageId=100");
  expect(messageLink({ id: "19:ch@thread.tacv2", conversationType: "channel" }, "171"))
    .toBe("https://teams.microsoft.com/l/message/19:ch@thread.tacv2/171?parentMessageId=171");
  expect(messageLink({ id: "19:ch@thread.tacv2;messageid=100" }, "171"))
    .toBe("https://teams.microsoft.com/l/message/19:ch@thread.tacv2/171?parentMessageId=100");
});

test("a sprout sink never DMs on Teams (#1221): no channel or a 1:1 is refused; other messages pass", () => {
  expect(sproutSinkRefusal({ sproutSink: true }, undefined)).toMatch(/no target/);
  expect(sproutSinkRefusal({ sproutSink: true, channel: DM }, refFor(refs, DM))).toMatch(/is a DM/);
  expect(sproutSinkRefusal({ sproutSink: true, channel: CHANNEL }, refFor(refs, CHANNEL))).toBeUndefined();
  expect(sproutSinkRefusal({ channel: DM }, refFor(refs, DM))).toBeUndefined(); // propose_send, notices
  expect(sproutSinkRefusal({}, undefined)).toBeUndefined();
});

describe("quoteMessageIdFor (#1273)", () => {
  const act = (conversationType: string | undefined, id: string | undefined, extra: { isTargeted?: boolean; value?: unknown } = {}) => ({
    id, from: { id: "29:u" }, recipient: { id: "28:bot", isTargeted: extra.isTargeted },
    conversation: { id: "19:chat@thread.v2", conversationType }, value: extra.value,
  });

  test("quotes an ordinary message in a group or meeting chat", () => {
    expect(quoteMessageIdFor(act("groupChat", "1700000000123"))).toBe("1700000000123");
    expect(quoteMessageIdFor({ ...act("groupChat", "1700000000124"), conversation: { id: "19:meeting_abc@thread.v2", conversationType: "groupChat" } })).toBe("1700000000124");
  });

  test.each([
    ["a 1:1 DM", act("personal", "1700000000123")],
    ["a channel post", act("channel", "1700000000123")],
    ["a channel thread reply", { ...act("channel", "1700000000123"), conversation: { id: POST, conversationType: "channel" } }],
    ["no conversation type", act(undefined, "1700000000123")],
    ["a targeted / pick", act("groupChat", "1700000000123", { isTargeted: true })],
    ["a card submit", act("groupChat", "1700000000123", { value: { beanAction: "confirm" } })],
    ["no id", act("groupChat", undefined)],
    ["an empty id", act("groupChat", "")],
    ["a zero id", act("groupChat", "0")],
    ["an all-zero id", act("groupChat", "0000")],
    ["a non-numeric id", act("groupChat", "f:abc-123")],
    ["a quote-breaking id", act("groupChat", '1"/><x')],
  ])("never quotes %s", (_, a) => {
    expect(quoteMessageIdFor(a)).toBeUndefined();
  });
});

test("only reply carries the quote; posts, cards and stream edits stay plain", async () => {
  const { calls, cont } = recorder();
  const ref: TeamsConversationRef = { serviceUrl: "https://smba", conversation: { id: "19:chat@thread.v2", conversationType: "groupChat" } };
  const fx = proactiveEffects(ref, cont, "1700000000123");
  await fx.reply("line one\nline two");
  await fx.post("echo");
  await fx.postCard({ type: "AdaptiveCard" });
  await fx.postStream!("streaming");
  await fx.editStream!("act-4", "streamed");
  expect(calls[0]?.activity).toMatchObject({
    type: "message",
    text: '<quoted messageId="1700000000123"/> line one\n\nline two',
    entities: [{ type: "quotedReply", quotedReply: { messageId: "1700000000123" } }],
    conversation: { id: "19:chat@thread.v2" },
  });
  // Public: no targeting on the outbound reply.
  expect(calls[0]?.activity).not.toHaveProperty("recipient");
  for (const c of calls.slice(1)) {
    expect(c.activity.entities).toBeUndefined();
    expect(String(c.activity.text ?? "")).not.toContain("<quoted");
  }
});

test("without a quote id the reply is plain text", async () => {
  const { calls, cont } = recorder();
  await proactiveEffects(refFor(refs, DM)!, cont).reply("hi");
  expect(calls[0]?.activity).toMatchObject({ type: "message", text: "hi" });
  expect(calls[0]?.activity.entities).toBeUndefined();
});

test("onReply gets each reply's and post's activity id with the plain text; cards and streams aren't reported", async () => {
  const { cont } = recorder();
  const seen: [string, string][] = [];
  const ref: TeamsConversationRef = { serviceUrl: "https://smba", conversation: { id: "19:chat@thread.v2", conversationType: "groupChat" } };
  const fx = proactiveEffects(ref, cont, "1700000000123", (id, t) => seen.push([id, t]));
  await fx.reply("**hi**");
  await fx.postCard({ type: "AdaptiveCard" });
  await fx.postStream!("streaming");
  await fx.post("echo");
  expect(seen).toEqual([["act-1", "**hi**"], ["act-4", "echo"]]);
});

describe("requester notify (#1296)", () => {
  const GROUP: TeamsConversationRef = { serviceUrl: "https://smba", conversation: { id: "19:chat@thread.v2", conversationType: "groupChat" } };
  const hostile = { id: "29:ann", name: `Ann <img src=x onerror=1> & "co"` };
  const at = "<at>Ann &lt;img src=x onerror=1&gt; &amp; \"co\"</at>";

  test("a pickup reply quotes the turn and @mentions the requester with an escaped name", async () => {
    const { calls, cont } = recorder();
    await proactiveEffects(GROUP, cont, "1700000000123").reply("on it", { mention: hostile });
    expect(calls[0]?.activity).toMatchObject({
      text: `<quoted messageId="1700000000123"/> ${at} on it`,
      entities: [
        { type: "quotedReply", quotedReply: { messageId: "1700000000123" } },
        { type: "mention", mentioned: { id: "29:ann", name: hostile.name }, text: at },
      ],
    });
    expect(String(calls[0]?.activity.text)).not.toContain("<img");
  });

  test("a run's result quotes the original request and @mentions the requester", async () => {
    const { calls, cont } = recorder();
    // A completion rides a fresh effects object: no turn quote of its own.
    const fx = proactiveEffects(GROUP, cont);
    await fx.postResult!("done", { mention: { id: "29:bo", name: "Bo" }, replyToId: "1700000000999" });
    await fx.postResult!("plain");
    expect(calls[0]?.activity).toMatchObject({
      text: '<quoted messageId="1700000000999"/> <at>Bo</at> done',
      entities: [
        { type: "quotedReply", quotedReply: { messageId: "1700000000999" } },
        { type: "mention", mentioned: { id: "29:bo", name: "Bo" }, text: "<at>Bo</at>" },
      ],
    });
    expect(calls[1]?.activity).toMatchObject({ text: "plain" });
    expect(calls[1]?.activity.entities).toBeUndefined();
  });

  test("a mention without a quote target is a plain @mention; cards never carry one", async () => {
    const { calls, cont } = recorder();
    const fx = proactiveEffects(refFor(refs, CHANNEL)!, cont);
    await fx.postResult!("done", { mention: { id: "29:bo", name: "Bo" } });
    await fx.postCard({ type: "AdaptiveCard" });
    expect(calls[0]?.activity).toMatchObject({ text: "<at>Bo</at> done", entities: [{ type: "mention", text: "<at>Bo</at>" }] });
    expect(calls[1]?.activity.entities).toBeUndefined();
  });
});
