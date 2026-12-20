import { expect, test } from "vitest";
import { MAX_CONTINUE_TAIL, MAX_CONTINUE_TITLE, MAX_EXCERPT_FIELD, MAX_SEED_CHARS, MAX_SEED_TURNS, parseDeskAck, parseDeskContinue, parseDeskContinueLink, parseDeskResume, parseDeskSaved, parseDeskTurn, parseMirrorStatus, parseBindingEnded } from "../src/chatops/desk.js";

test("parseDeskTurn keeps only the three fields of a well-formed turn", () => {
  expect(parseDeskTurn({ type: "desk-turn", requestId: "r1", conversationId: "c1", text: "hi", fromId: "x" }))
    .toEqual({ type: "desk-turn", requestId: "r1", conversationId: "c1", text: "hi" });
});

test("parseDeskTurn rejects malformed, oversized and unknown messages", () => {
  const ok = { type: "desk-turn", requestId: "r1", conversationId: "c1", text: "hi" };
  for (const bad of [
    null, "desk-turn", 42, {}, { ...ok, type: "turn" }, { ...ok, requestId: "" }, { ...ok, requestId: 1 },
    { ...ok, conversationId: undefined }, { ...ok, text: "   " }, { ...ok, text: ["hi"] },
    { ...ok, requestId: "r".repeat(201) }, { ...ok, conversationId: "c".repeat(201) }, { ...ok, text: "x".repeat(64_001) },
  ]) expect(parseDeskTurn(bad)).toBeUndefined();
});

test("parseDeskAck accepts ok or a known refusal code, and never carries text", () => {
  expect(parseDeskAck({ type: "desk-ack", requestId: "r1", ok: true, text: "secret" })).toEqual({ type: "desk-ack", requestId: "r1", ok: true });
  expect(parseDeskAck({ type: "desk-ack", requestId: "r1", refused: "queue-full", detail: "secret" }))
    .toEqual({ type: "desk-ack", requestId: "r1", refused: "queue-full" });
  for (const bad of [
    undefined, { type: "desk-ack", requestId: "r1" }, { type: "desk-ack", requestId: "r1", ok: false },
    { type: "desk-ack", requestId: "r1", refused: "nope" }, { type: "desk-ack", requestId: "r1", ok: true, refused: "too-long" },
    { type: "desk-ack", requestId: "", ok: true }, { type: "saved", requestId: "r1", ok: true },
    { type: "desk-ack", requestId: "r1", refused: "hasOwnProperty" },
  ]) expect(parseDeskAck(bad)).toBeUndefined();
});

test("parseDeskSaved accepts a conversation id only", () => {
  expect(parseDeskSaved({ type: "saved", conversationId: "c1", text: "x" })).toEqual({ type: "saved", conversationId: "c1" });
  for (const bad of [null, { type: "saved" }, { type: "saved", conversationId: "" }, { type: "saved", conversationId: "c".repeat(201) }, { type: "desk-ack", conversationId: "c1" }]) {
    expect(parseDeskSaved(bad)).toBeUndefined();
  }
});

test("parseDeskResume carries only a request and conversation id — never a session, CLI or project", () => {
  expect(parseDeskResume({ type: "desk-resume", requestId: "r1", conversationId: "c1", sessionId: "forged", cli: "codex", projectPath: "/x" }))
    .toEqual({ type: "desk-resume", requestId: "r1", conversationId: "c1" });
  for (const bad of [null, { type: "desk-resume", requestId: "r1" }, { type: "desk-turn", requestId: "r1", conversationId: "c1" }, { type: "desk-resume", requestId: "", conversationId: "c1" }]) {
    expect(parseDeskResume(bad)).toBeUndefined();
  }
});

test("parseDeskContinue keeps one mode's fields and drops mixed, oversized or malformed payloads", () => {
  const chat = { type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: " Plans ", tail: "> User: hi", count: 1 };
  const agent = { type: "desk-continue", requestId: "r1", mode: "agent", channelId: "c1", title: "Fix", sessionId: "0b5c6f1e-1111-4222-8333-444455556666" };
  expect(parseDeskContinue({ ...chat, ownerId: "forged" }))
    .toEqual({ type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: "Plans", tail: "> User: hi", count: 1 });
  expect(parseDeskContinue({ ...agent, cli: "codex" }))
    .toEqual({ type: "desk-continue", requestId: "r1", mode: "agent", channelId: "c1", title: "Fix", sessionId: agent.sessionId });
  for (const bad of [
    null, { ...chat, type: "desk-turn" }, { ...chat, mode: "other" }, { ...chat, mode: undefined },
    { ...chat, sessionId: agent.sessionId }, { ...agent, tail: "x" }, { ...agent, count: 1 },
    { ...chat, title: "  " }, { ...chat, title: "t".repeat(MAX_CONTINUE_TITLE + 1) },
    { ...chat, tail: "" }, { ...chat, tail: "x".repeat(MAX_CONTINUE_TAIL + 1) },
    { ...chat, count: 0 }, { ...chat, count: 1.5 }, { ...chat, count: "1" }, { ...chat, count: 201 },
    { ...chat, channelId: "" }, { ...chat, requestId: "r".repeat(201) },
    { ...agent, sessionId: "../etc" }, { ...agent, sessionId: undefined },
  ]) expect(parseDeskContinue(bad)).toBeUndefined();
});

test("parseDeskContinue takes the excerpt in both modes, drops a blank one, and refuses an oversized one (#1189)", () => {
  const chat = { type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: "Plans", tail: "> User: hi", count: 1 };
  const agent = { type: "desk-continue", requestId: "r1", mode: "agent", channelId: "c1", title: "Fix", sessionId: "0b5c6f1e-1111-4222-8333-444455556666" };
  const max = "x".repeat(MAX_EXCERPT_FIELD);
  for (const req of [chat, agent]) {
    expect(parseDeskContinue({ ...req, lastAsk: "ask", lastFinal: max })).toMatchObject({ lastAsk: "ask", lastFinal: max });
    expect(parseDeskContinue({ ...req, lastAsk: "  " })).not.toHaveProperty("lastAsk");
    expect(parseDeskContinue({ ...req, lastFinal: `${max}x` })).toBeUndefined();
    expect(parseDeskContinue({ ...req, lastAsk: 3 })).toBeUndefined();
  }
});

test("parseDeskAck keeps a thread id and a partial outcome, and nothing else", () => {
  expect(parseDeskAck({ type: "desk-ack", requestId: "r1", ok: true, threadId: "t1", tail: "secret" }))
    .toEqual({ type: "desk-ack", requestId: "r1", ok: true, threadId: "t1" });
  expect(parseDeskAck({ type: "desk-ack", requestId: "r1", partial: true, threadId: "t1", error: "secret" }))
    .toEqual({ type: "desk-ack", requestId: "r1", partial: true, threadId: "t1" });
  expect(parseDeskAck({ type: "desk-ack", requestId: "r1", refused: "thread-failed", threadId: "t1" }))
    .toEqual({ type: "desk-ack", requestId: "r1", refused: "thread-failed" });
  for (const bad of [
    { type: "desk-ack", requestId: "r1", partial: true }, { type: "desk-ack", requestId: "r1", partial: "yes", threadId: "t1" },
    { type: "desk-ack", requestId: "r1", ok: true, threadId: "" }, { type: "desk-ack", requestId: "r1", ok: true, threadId: 7 },
    { type: "desk-ack", requestId: "r1", ok: true, partial: true, threadId: "t1" },
    { type: "desk-ack", requestId: "r1", partial: true, threadId: "t1", refused: "no-owner" },
  ]) expect(parseDeskAck(bad)).toBeUndefined();
});

test("parseMirrorStatus keeps only the ids and a known code — never text (#1578)", () => {
  expect(parseMirrorStatus({ type: "mirror-failed", conversationId: "th1", generation: "g1", code: "unknown-channel", text: "secret", body: "x" }))
    .toEqual({ type: "mirror-failed", conversationId: "th1", generation: "g1", code: "unknown-channel" });
  expect(parseMirrorStatus({ type: "mirror-ok", conversationId: "th1", generation: "g1", code: "gave-up", text: "secret" }))
    .toEqual({ type: "mirror-ok", conversationId: "th1", generation: "g1" });
  const ok = { type: "mirror-failed", conversationId: "th1", generation: "g1", code: "gave-up" };
  for (const bad of [
    null, "mirror-ok", {}, { ...ok, type: "mirror" }, { ...ok, code: "Missing Access: secret" }, { ...ok, code: 10003 },
    { ...ok, conversationId: "" }, { ...ok, generation: 1 }, { ...ok, generation: "g".repeat(201) },
  ]) expect(parseMirrorStatus(bad)).toBeUndefined();
});

// #1579: Continue in Discord links a plain chat.
test("parseDeskContinueLink keeps known fields and drops over-cap or malformed payloads", () => {
  const ok = {
    type: "desk-continue-link", requestId: "r1", desktopId: "d1", channelId: "c1", title: " Week plan ",
    seed: { summary: "earlier", turns: [{ key: "desktop:a", role: "user", content: "hi", display: "x" }] }, lastAsk: "hi",
  };
  expect(parseDeskContinueLink({ ...ok, ownerId: "forged" })).toEqual({
    type: "desk-continue-link", requestId: "r1", desktopId: "d1", channelId: "c1", title: "Week plan",
    seed: { summary: "earlier", turns: [{ key: "desktop:a", role: "user", content: "hi" }] }, lastAsk: "hi",
  });
  expect(parseDeskContinueLink({ ...ok, threadId: "th-1" })).toMatchObject({ threadId: "th-1" });
  const turn = (i: number, content = "x") => ({ key: `desktop:${i}`, role: "user", content });
  for (const bad of [
    { ...ok, type: "desk-continue" }, { ...ok, desktopId: "" }, { ...ok, channelId: undefined }, { ...ok, threadId: "" },
    { ...ok, title: "x".repeat(MAX_CONTINUE_TITLE + 1) }, { ...ok, seed: undefined }, { ...ok, seed: { turns: "no" } },
    { ...ok, seed: { turns: [{ key: "a", role: "user", content: "x" }] } }, // a key outside desktop:
    { ...ok, seed: { turns: [{ key: "desktop:a", role: "system", content: "x" }] } },
    { ...ok, seed: { summary: 5, turns: [] } },
    { ...ok, seed: { turns: Array.from({ length: MAX_SEED_TURNS + 1 }, (_, i) => turn(i)) } },
    { ...ok, seed: { summary: "s", turns: [turn(1, "x".repeat(MAX_SEED_CHARS))] } },
    { ...ok, lastAsk: "x".repeat(MAX_EXCERPT_FIELD + 1) },
  ]) expect(parseDeskContinueLink(bad)).toBeUndefined();
  expect(parseDeskContinueLink({ ...ok, seed: { turns: Array.from({ length: MAX_SEED_TURNS }, (_, i) => turn(i)) } })).toBeDefined();
});

test("parseBindingEnded keeps only the three ids — never text (#1580)", () => {
  const ok = { type: "binding-ended", conversationId: "th1", desktopId: "d1", generation: "g1" };
  expect(parseBindingEnded({ ...ok, text: "secret", summary: "x" })).toEqual(ok);
  for (const bad of [
    null, "binding-ended", {}, { ...ok, type: "saved" }, { ...ok, conversationId: "" }, { ...ok, desktopId: 1 },
    { ...ok, generation: undefined }, { ...ok, generation: "g".repeat(201) },
  ]) expect(parseBindingEnded(bad)).toBeUndefined();
});
