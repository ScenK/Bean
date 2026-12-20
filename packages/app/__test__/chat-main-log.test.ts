import { describe, expect, it } from "vitest";
import { keyedTurns } from "../src/renderer/components/chat/agent-mode.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

// Home on the main log (#997): the keys the host dedupes on.
describe("keyedTurns", () => {
  it("keys turns by item id, cards by id + record, and leaves posts and summaries out", () => {
    const items = [
      { kind: "user", id: "u1", text: "hi", source: "typed" },
      { kind: "reply", id: "r1", text: "hello" },
      { kind: "note", id: "n1", note: { title: "T", body: "B" }, state: "pending" },
      { kind: "post", id: "p1", postId: "x", sprout: "digest", at: "2026-11-20T00:00:00Z", text: "news" },
      { kind: "summary", id: "s1", text: "earlier" },
      { kind: "status", id: "st", text: "ok", tone: "info" },
    ] as ChatItem[];
    const out = keyedTurns(items);
    expect(out.map((t) => t.key)).toEqual(["u1", "r1", expect.stringMatching(/^n1:\[card: note/)]);
    expect(out.map((t) => t.content)).not.toContain("earlier");
    // A card's next state is one more line, under a new key.
    const saved = keyedTurns([{ ...items[2], state: "saved" } as ChatItem]);
    expect(saved[0]!.key).not.toBe(out[2]!.key);
  });

  it("#1187: a live final carries its full text as `display`; a settled card its outcome line; pending cards and Bean's turns none", () => {
    const long = "y".repeat(17_000); // past AGENT_FINAL_CHARS (16k)
    const out = keyedTurns([
      { kind: "user", id: "u1", text: "hi", source: "typed" },
      { kind: "reply", id: "r1", text: "hello" },
      { kind: "reply", id: "r2", text: ` ${long} `, agent: "claude" },
      { kind: "reply", id: "r3", text: "partial", agent: "claude", streaming: true },
      { kind: "note", id: "n1", note: { title: "T", body: "B" }, state: "pending" },
      { kind: "note", id: "n2", note: { title: "T", body: "B" }, state: "saved" },
    ] as ChatItem[]);
    expect(out.map((t) => t.display)).toEqual([undefined, undefined, `**Claude Code**\n${long}`, undefined, "[card: note — saved]"]);
    expect(out[2]!.content.length).toBeLessThan(long.length); // the model view stays capped
    const huge = keyedTurns([{ kind: "reply", id: "r4", text: "z".repeat(30_000), agent: "codex" } as ChatItem]);
    expect(huge[0]!.display!.length).toBe(20_000);
    expect(huge[0]!.display).toMatch(/…\(full text in Bean's chat\)$/);
  });

  it("#1578: a bound chat's displays are its thread's — a card waiting on the desk, then its outcome; nothing else", () => {
    const sprout = (state: string) => ({ kind: "sprout", id: "s1", plan: { routine: "pr-digest", action: "run" }, state });
    const items = [
      { kind: "user", id: "u1", text: "hi", source: "typed" },
      { kind: "reply", id: "r1", text: "hello" },
      { kind: "reply", id: "r2", text: "final", agent: "claude" },
      sprout("pending"),
      sprout("running"),
      { kind: "note", id: "n1", note: { title: "Private title", body: "B" }, state: "saved" },
      { kind: "note", id: "n2", note: { title: "T", body: "B" }, state: "dismissed" },
    ] as ChatItem[];
    expect(keyedTurns(items, true).map((t) => t.display)).toEqual([
      undefined, undefined, undefined, '🖥 Waiting on the desk: sprout "pr-digest"', undefined, "✅ note (at the desk)", "✖ note (at the desk)",
    ]);
    // Home's displays are unchanged.
    expect(keyedTurns(items).map((t) => t.display)).toEqual([
      undefined, undefined, "**Claude Code**\nfinal", undefined, '[card: sprout "pr-digest" — running]', "[card: note — saved]", "[card: note — dismissed]",
    ]);
  });
});
