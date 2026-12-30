import { expect, test } from "vitest";
import { cursorForSave, episodeOf, type ChatItem } from "../src/chat-transcript.js";

const said = (id: string, more: Partial<Extract<ChatItem, { kind: "user" }>> = {}): ChatItem => ({ kind: "user", id, text: id, source: "typed", ...more });
const reply = (id: string): ChatItem => ({ kind: "reply", id, text: id });
const summary = (id: string): ChatItem => ({ kind: "summary", id, text: "so far" });
const status = (id: string): ChatItem => ({ kind: "status", id, tone: "info", text: id });
/** What each turn is: `+` = new words the user typed. */
const read = (items: ChatItem[], cursor: string): string[] | undefined =>
  episodeOf(items, cursor)?.turns.map((t) => `${t.source === "typed" ? "+" : ""}${t.content}`);

test("a chat without a cursor gets the item before its first new typed message", () => {
  const old = [said("u1"), reply("r1")];
  expect(cursorForSave(null, old, [...old, reply("r2")])).toBeNull();
  expect(cursorForSave(null, old, [...old, said("u2", { source: "loopback" })])).toBeNull();
  expect(cursorForSave(null, old, [...old, status("s"), said("u2"), said("u3")])).toBe("s");
  expect(cursorForSave(null, [], [said("u1")])).toBe("");
});

test("a cursor stays put, and follows a removed item back to the one before it", () => {
  const old = [reply("r1"), said("u2"), status("stopped")];
  expect(cursorForSave("", old, [said("x")])).toBe("");
  expect(cursorForSave("u2", old, [...old, said("u3")])).toBe("u2");
  expect(cursorForSave("stopped", old, [reply("r1"), said("u3")])).toBe("r1"); // Edit & resend
  expect(cursorForSave("r1", old, [said("u3")])).toBe("r1"); // trimmed: nothing before it is left
});

test("an episode is what follows the cursor; what came before is context", () => {
  const items = [said("u1"), reply("r1"), said("u2"), reply("r2")];
  expect(read(items, "")).toEqual(["+u1", "r1", "+u2", "r2"]);
  expect(read(items, "r1")).toEqual(["u1", "r1", "+u2", "r2"]);
  expect(episodeOf(items, "r1")?.through).toBe("r2");
  expect(read(items, "u2")).toBeUndefined();
  // Words typed to an agent count; a skill's prompt and a result fed back don't.
  expect(read([said("a", { source: "live", to: "claude" })], "")).toEqual(["+a"]);
  expect(read([said("a", { source: "live", display: "/x" }), said("b", { source: "loopback" })], "")).toBeUndefined();
});

test("a trimmed cursor starts after the latest summary, else at the oldest item", () => {
  expect(read([said("u1"), summary("s"), said("u2")], "gone")).toEqual(["+u2"]);
  expect(read([said("u1"), reply("r1")], "gone")).toEqual(["+u1", "r1"]);
  // A summary written mid-episode hides nothing that wasn't reviewed.
  expect(read([reply("r0"), said("u1"), summary("s"), said("u2")], "r0")).toEqual(["+u1", "+u2"]);
});

test("forgotten and undone facts are known, and the words that forgot one are only context", () => {
  const items: ChatItem[] = [
    said("t1"), reply("t1:reply"), said("t2"), reply("t2:reply"), { kind: "forgot", id: "f", text: "lives in Seattle", state: "kept" }, said("t3"),
    { kind: "memory", id: "m", saved: [{ id: "1", text: "likes tea" }], state: "undone" },
  ];
  expect(read(items, "")).toEqual(["+t1", "t1:reply", "t2", "t2:reply", "+t3"]);
  expect(episodeOf(items, "")?.known).toEqual(["lives in Seattle", "likes tea"]);
});
