import { expect, test } from "vitest";
import { MAX_CONTINUE_TAIL, MAX_CONTINUE_TITLE, MAX_EXCERPT_FIELD, MAX_SEED_CHARS, MAX_SEED_TURNS, parseDeskAck, parseDeskContinue, parseDeskContinueLink, parseDeskResume, parseDeskSaved, parseDeskTurn, parseMirrorStatus, parseBindingEnded, MAX_BOUND_IMAGES, parentBoundClient, parseBoundAck, parseBoundLive, parseBoundReady, parseBoundSteer, parseBoundStop, parseBoundStart, parseBoundLiveEvent, parseReleaseAck, parseReleaseLive } from "../src/chatops/desk.js";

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

test("parseDeskContinue keeps a plain chat's fields and drops agent mode (#1587), mixed, oversized or malformed payloads", () => {
  const chat = { type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: " Plans ", tail: "> User: hi", count: 1 };
  const agent = { type: "desk-continue", requestId: "r1", mode: "agent", channelId: "c1", title: "Fix", sessionId: "0b5c6f1e-1111-4222-8333-444455556666" };
  expect(parseDeskContinue({ ...chat, ownerId: "forged" }))
    .toEqual({ type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: "Plans", tail: "> User: hi", count: 1 });
  for (const bad of [
    agent, { ...agent, cli: "codex" },
    null, { ...chat, type: "desk-turn" }, { ...chat, mode: "other" }, { ...chat, mode: undefined },
    { ...chat, sessionId: agent.sessionId }, { ...agent, tail: "x" }, { ...agent, count: 1 },
    { ...chat, title: "  " }, { ...chat, title: "t".repeat(MAX_CONTINUE_TITLE + 1) },
    { ...chat, tail: "" }, { ...chat, tail: "x".repeat(MAX_CONTINUE_TAIL + 1) },
    { ...chat, count: 0 }, { ...chat, count: 1.5 }, { ...chat, count: "1" }, { ...chat, count: 201 },
    { ...chat, channelId: "" }, { ...chat, requestId: "r".repeat(201) },
    { ...agent, sessionId: "../etc" }, { ...agent, sessionId: undefined },
  ]) expect(parseDeskContinue(bad)).toBeUndefined();
});

test("parseDeskContinue takes the excerpt, drops a blank one, and refuses an oversized one (#1189)", () => {
  const chat = { type: "desk-continue", requestId: "r1", mode: "chat", channelId: "c1", title: "Plans", tail: "> User: hi", count: 1 };
  const max = "x".repeat(MAX_EXCERPT_FIELD);
  for (const req of [chat]) {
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
  // An agent chat (#1587): its CLI, and its CLI session id once reported.
  const SID = "0b5c6f1e-1111-4222-8333-444455556666";
  expect(parseDeskContinueLink({ ...ok, threadAgent: "claude", sessionId: SID })).toMatchObject({ threadAgent: "claude", sessionId: SID });
  expect(parseDeskContinueLink({ ...ok, threadAgent: "codex" })).toMatchObject({ threadAgent: "codex" });
  for (const bad of [{ ...ok, threadAgent: "bash" }, { ...ok, sessionId: SID }, { ...ok, threadAgent: "claude", sessionId: "../etc" }]) {
    expect(parseDeskContinueLink(bad)).toBeUndefined();
  }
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

// #1585: Discord steers and stops a linked chat's host-held session.
test("parseBoundLive keeps only ids, a known state and a live CLI", () => {
  const ok = { type: "bound-live", conversationId: "th1", generation: "g1", sessionId: "s1", state: "running", cli: "claude" };
  expect(parseBoundLive({ ...ok, text: "secret", projectPath: "/p" })).toEqual(ok);
  for (const bad of [null, { ...ok, type: "bound-ready" }, { ...ok, state: "busy" }, { ...ok, cli: "gpt" }, { ...ok, sessionId: "" }, { ...ok, generation: 1 }]) {
    expect(parseBoundLive(bad)).toBeUndefined();
  }
});

test("bot → host bound messages carry no text: each parser rebuilds only its own fields", () => {
  const steer = { type: "bound-steer", requestId: "r1", conversationId: "th1", generation: "g1", sessionId: "s1", seq: 3 };
  expect(parseBoundSteer({ ...steer, text: "secret", content: "x", fromName: "Scen" })).toEqual(steer);
  expect(parseBoundSteer({ ...steer, images: ["/tmp/a.png"] })).toEqual({ ...steer, images: ["/tmp/a.png"] });
  expect(parseBoundStop({ ...steer, type: "bound-stop", text: "stop it" })).toEqual({ type: "bound-stop", requestId: "r1", conversationId: "th1", generation: "g1", sessionId: "s1" });
  expect(parseBoundReady({ type: "bound-ready", text: "x" })).toEqual({ type: "bound-ready" });
  for (const bad of [
    { ...steer, seq: 0 }, { ...steer, seq: 1.5 }, { ...steer, seq: "3" }, { ...steer, requestId: "" }, { ...steer, generation: undefined },
    { ...steer, images: [] }, { ...steer, images: ["rel/a.png"] }, { ...steer, images: "/tmp/a.png" }, { ...steer, images: [3] },
    { ...steer, images: Array.from({ length: MAX_BOUND_IMAGES + 1 }, (_, i) => `/tmp/${i}.png`) },
  ]) expect(parseBoundSteer(bad)).toBeUndefined();
  expect(parseBoundStop({ type: "bound-stop", requestId: "r1", conversationId: "th1", generation: "g1" })).toBeUndefined();
  // Nothing a bot sends the host has a field that could hold the owner's words.
  for (const m of [parseBoundSteer({ ...steer, images: ["/tmp/a.png"] }), parseBoundStop({ ...steer, type: "bound-stop" }), parseBoundReady({ type: "bound-ready" })]) {
    expect(Object.keys(m ?? {}).filter((k) => !["type", "requestId", "conversationId", "generation", "sessionId", "seq", "images"].includes(k))).toEqual([]);
  }
});

test("bound-start (#1586) carries ids, a seq and the card's picks only; a resume nothing but the binding", () => {
  const start = { type: "bound-start", requestId: "r1", conversationId: "th1", generation: "g1", action: "start", selection: { cli: "claude", model: "opus", project: "/p", skill: "review" }, seq: 4 };
  expect(parseBoundStart({ ...start, text: "secret", selection: { ...start.selection, prompt: "secret" } })).toEqual(start);
  const resume = { type: "bound-start", requestId: "r2", conversationId: "th1", generation: "g1", action: "resume" };
  expect(parseBoundStart(resume)).toEqual(resume);
  const card = { ...resume, sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
  expect(parseBoundStart(card)).toEqual(card); // a Continue live card's session
  expect(parseBoundStart({ ...start, sessionId: card.sessionId })).toBeUndefined();
  expect(parseBoundStart({ ...resume, sessionId: "../../x" })).toBeUndefined();
  for (const bad of [
    { ...start, action: "spawn" }, { ...start, seq: 0 }, { ...start, selection: { cli: "gpt" } }, { ...start, selection: { cli: "claude", model: "" } },
    { ...start, selection: { cli: "claude", skill: 3 } }, { ...resume, seq: 2 }, { ...resume, selection: { cli: "claude" } }, { ...start, generation: "" },
  ]) expect(parseBoundStart(bad)).toBeUndefined();
});

test("bound-live-event (#1586): a known render event, rebuilt; anything else dropped", () => {
  const base = { type: "bound-live-event", conversationId: "th1", generation: "g1", sessionId: "s1", n: 3 };
  expect(parseBoundLiveEvent({ ...base, event: { type: "text", text: "hi", extra: 1 } })).toEqual({ ...base, event: { type: "text", text: "hi" } });
  expect(parseBoundLiveEvent({ ...base, event: { type: "turn", result: "done", images: ["/a.png"] } })).toEqual({ ...base, event: { type: "turn", result: "done", images: ["/a.png"] } });
  expect(parseBoundLiveEvent({ ...base, event: { type: "started", cli: "codex", project: "Bean" } })?.event).toEqual({ type: "started", cli: "codex", project: "Bean" });
  for (const bad of [
    { ...base, n: 0, event: { type: "turn-start" } }, { ...base, event: { type: "output", line: "▸ Read" } }, { ...base, event: { type: "ended", reason: "gone" } },
    { ...base, event: { type: "turn", result: "x", images: ["rel.png"] } }, { ...base, event: { type: "started", cli: "gpt", project: "x" } }, { ...base, sessionId: "" },
  ]) expect(parseBoundLiveEvent(bad)).toBeUndefined();
});

test("parseBoundAck accepts ok or a known refusal only", () => {
  expect(parseBoundAck({ type: "bound-ack", requestId: "r1", ok: true, detail: "x" })).toEqual({ type: "bound-ack", requestId: "r1", ok: true });
  expect(parseBoundAck({ type: "bound-ack", requestId: "r1", refused: "stale-generation" })).toEqual({ type: "bound-ack", requestId: "r1", refused: "stale-generation" });
  for (const bad of [{ type: "bound-ack", requestId: "r1" }, { type: "bound-ack", requestId: "r1", refused: "unreachable" }, { type: "bound-ack", requestId: "r1", ok: true, refused: "no-session" }]) {
    expect(parseBoundAck(bad)).toBeUndefined();
  }
});

test("parentBoundClient: an ack settles its own request once; a duplicate or stray ack is ignored", async () => {
  const sent: { requestId: string }[] = [];
  let deliver: (raw: unknown) => void = () => {};
  let n = 0;
  const client = parentBoundClient({
    connected: () => true, send: (m, cb) => { sent.push(m); cb(null); },
    onMessage: (cb) => { deliver = cb; }, onDisconnect: () => {},
  }, 1000, () => `r${++n}`);
  const first = client.steer({ conversationId: "th1", generation: "g1", sessionId: "s1", seq: 1 });
  const second = client.stop({ conversationId: "th1", generation: "g1", sessionId: "s1" });
  deliver({ type: "bound-ack", requestId: "r1", refused: "queue-full" });
  deliver({ type: "bound-ack", requestId: "r1", ok: true }); // duplicate: ignored
  deliver({ type: "bound-ack", requestId: "r9", ok: true }); // never asked: ignored
  deliver({ type: "bound-ack", requestId: "r2", ok: true });
  expect(await first).toEqual({ refused: "queue-full" });
  expect(await second).toEqual({ ok: true });
  expect(sent.map((m) => m.requestId)).toEqual(["r1", "r2"]);
  const third = client.start({ conversationId: "th1", generation: "g1", action: "resume" });
  deliver({ type: "bound-ack", requestId: "r3", refused: "no-record" });
  expect(await third).toEqual({ refused: "no-record" });
  expect(sent.at(-1)).toEqual({ type: "bound-start", requestId: "r3", conversationId: "th1", generation: "g1", action: "resume" });
  const offline = parentBoundClient({ connected: () => false, send: () => {}, onMessage: () => {}, onDisconnect: () => {} });
  expect(await offline.stop({ conversationId: "th1", generation: "g1", sessionId: "s1" })).toEqual({ refused: "unreachable" });
});

test("release-live / release-ack (#1589): ids only — no text crosses, extra fields dropped, unknown refusals rejected", () => {
  const req = { type: "release-live", requestId: "r1", conversationId: "th1", generation: "g1" };
  expect(parseReleaseLive({ ...req, text: "secret", sessionId: "s1" })).toEqual(req);
  expect(parseReleaseLive({ ...req, generation: "" })).toBeUndefined();
  expect(parseReleaseLive({ ...req, type: "desk-turn" })).toBeUndefined();
  expect(parseReleaseAck({ type: "release-ack", requestId: "r1", ok: true, text: "x" })).toEqual({ type: "release-ack", requestId: "r1", ok: true });
  for (const refused of ["busy", "resuming", "no-record", "stale-generation"]) {
    expect(parseReleaseAck({ type: "release-ack", requestId: "r1", refused })).toEqual({ type: "release-ack", requestId: "r1", refused });
  }
  expect(parseReleaseAck({ type: "release-ack", requestId: "r1", refused: "nope" })).toBeUndefined();
  expect(parseReleaseAck({ type: "release-ack", requestId: "r1", ok: true, refused: "busy" })).toBeUndefined();
  // A desk turn pinned to a binding's generation keeps it; a bad one drops the request.
  const turn = { type: "desk-turn", requestId: "r1", conversationId: "th1", text: "go" };
  expect(parseDeskTurn({ ...turn, generation: "g1" })).toEqual({ ...turn, generation: "g1" });
  expect(parseDeskTurn({ ...turn, generation: 7 })).toBeUndefined();
  expect(parseDeskTurn({ ...turn, device: "ipad" })).toEqual({ ...turn, device: "ipad" });
  for (const device of ["toString", "tv", 7]) expect(parseDeskTurn({ ...turn, device })).toEqual(turn); // only a label: the words still go
});
