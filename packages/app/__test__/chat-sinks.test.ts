import { describe, expect, it } from "vitest";
import type { RoutineChatopsSink } from "@bean/core";
import { chatTargets, cleanChatSinks, destinations } from "../src/renderer/components/routines/chat-sinks.js";

const mixed: RoutineChatopsSink[] = [
  { transport: "discord" },
  { transport: "discord", channel: "111" },
  { transport: "discord", channel: "222" },
  { transport: "discord", user: "u1" },
  { transport: "teams", channel: "19:abc@thread.v2" },
];

describe("cleanChatSinks", () => {
  it("keeps every distinct entry as-is (same objects)", () => {
    const out = cleanChatSinks({ chatops: mixed, note: true });
    expect(out.chatops).toHaveLength(5);
    out.chatops!.forEach((c, i) => expect(c).toBe(mixed[i]));
    expect(out.note).toBe(true);
  });

  it("trims ids, drops blank rows and exact duplicates", () => {
    const out = cleanChatSinks({ chatops: [
      { transport: "discord", channel: " 111 " },
      { transport: "discord", channel: "   " },
      { transport: "discord", channel: "" },
      { transport: "discord", channel: "111" },
      { transport: "teams", channel: "111" }, // other transport: not a duplicate
      { transport: "teams" },
      { transport: "teams" },
    ] });
    expect(out.chatops).toEqual([
      { transport: "discord", channel: "111" },
      { transport: "teams", channel: "111" },
      { transport: "teams" },
    ]);
  });

  it("drops chatops and the only-on-problems rule when nothing is left", () => {
    expect(cleanChatSinks({ chatops: [{ transport: "teams", channel: " " }], chatopsOnlyOnProblems: true, chatopsVerbatim: true, notify: true }))
      .toEqual({ notify: true });
  });

  it("keeps a legacy sinks.home and DM-to-you row for the owner to remove — never stripped silently (#1221)", () => {
    expect(cleanChatSinks({ chatops: [{ transport: "teams", channel: " " }], chatopsOnlyOnProblems: true, chatopsVerbatim: true, home: { ttlMinutes: 15 }, notify: true }))
      .toEqual({ home: { ttlMinutes: 15 }, notify: true });
    expect(cleanChatSinks({ chatops: [{ transport: "teams" }], home: {} }))
      .toEqual({ chatops: [{ transport: "teams" }], home: {} });
  });
});

describe("chatTargets", () => {
  it("names each destination once", () => {
    expect(chatTargets(mixed)).toEqual(["2 Discord channels", "1 Discord member DM", "1 Teams conversation"]);
    expect(chatTargets([{ transport: "teams" }, { transport: "teams", channel: "a" }, { transport: "teams", channel: "b" }, { transport: "teams", channel: "" }]))
      .toEqual(["2 Teams conversations"]);
    expect(chatTargets(undefined)).toEqual([]);
  });
});

describe("destinations", () => {
  it("lists every chat entry, not just the first per transport", () => {
    const { on, off } = destinations({ chatops: mixed });
    expect(on).toEqual([
      "Discord channel 111",
      "Discord channel 222",
      "Discord member DM (u1)",
      "Teams conversation 19:abc@thread.v2",
    ]);
    expect(off).toEqual(["no note", "no desktop notification"]);
  });

  it("puts the For-you destinations first, feedBrain leading", () => {
    expect(destinations({ note: true, chatops: [{ transport: "teams", channel: "c" }] }, true, "Mo").on).toEqual([
      "Mo watches what this finds — Seeds & check-ins",
      "Saved as a note on your Daily Dashboard",
      "Teams conversation c",
    ]);
  });
});

describe("alias sinks", () => {
  it("aren't merged with the default DM; exact alias duplicates are", () => {
    const out = cleanChatSinks({ chatops: [
      { transport: "teams" }, { transport: "teams", alias: "Ops" }, { transport: "teams", alias: "Ops" }, { transport: "teams", alias: "Dev" },
    ] });
    expect(out.chatops).toEqual([{ transport: "teams" }, { transport: "teams", alias: "Ops" }, { transport: "teams", alias: "Dev" }]);
  });

  it("count as conversations in the footer and show by name in the review", () => {
    expect(chatTargets([{ transport: "teams", alias: "Ops" }, { transport: "teams", channel: "c" }])).toEqual(["2 Teams conversations"]);
    expect(destinations({ chatops: [{ transport: "discord", alias: "Ops" }] }).on).toEqual(['Discord channel "Ops"']);
  });
});
