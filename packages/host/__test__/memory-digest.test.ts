import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendMemories, dbFile, getMemoryMeta, maybeDream, restoreDreamRun, setMemoryMeta, type Memory, type OutboxMessage,
} from "@bean/core";
import { sendMemoryDigestIfDue, type MemoryDigestDeps } from "../src/memory-digest.js";
import type { ChatopsBot } from "../src/chatops-servers.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bean-digest-"));
  file = dbFile(dir);
});
afterEach(async () => {

  await rm(dir, { recursive: true, force: true });
});

const LAST = "2026-11-13T08:00:00.000Z";
const NOW = new Date("2026-11-14T09:00:00.000Z");
const row = (id: string, text: string, over: Partial<Memory> = {}): Memory =>
  ({ id, text, createdAt: "2026-11-13T12:00:00.000Z", ...over });

function deps(over: Partial<MemoryDigestDeps> = {}, bots: ChatopsBot[] = ["discord", "teams"]) {
  const sent: Omit<OutboxMessage, "id" | "createdAt">[] = [];
  const d: MemoryDigestDeps = {
    dbFile: file, canRun: () => true, runningBots: () => bots, ownerIds: async () => ["owner-1"],
    labels: () => new Map([["discord:c1", "#design"]]),
    enqueue: async (msg) => { sent.push(msg); return "id"; },
    now: () => NOW,
    ...over,
  };
  return { d, sent };
}

test("every running bot gets one owner DM with shared + owner rows, never a member's; then the watermark advances", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [
    row("a", "Kind of want it to be blue.", { sourceId: "discord:c1", sourceTitle: "old-name", context: "logo color" }),
    row("b", "owner secret", { subjectId: "owner-1" }),
    row("c", "member secret", { subjectId: "member-9" }),
    row("d", "old fact", { createdAt: "2026-11-12T00:00:00.000Z" }),
  ]);
  const { d, sent } = deps();
  expect(await sendMemoryDigestIfDue(d)).toBe(2);
  expect(sent.map((m) => m.transport)).toEqual(["discord", "teams"]);
  for (const m of sent) {
    expect(m.channel).toBeUndefined();
    expect(m.displayBody).toBeUndefined();
    expect(m.context).toBe(false);
  }
  const body = sent[0]!.body;
  expect(body).toContain("#design\n- Kind of want it to be blue. (re: logo color)");
  expect(body).toContain("owner secret");
  expect(body).not.toContain("member secret");
  expect(body).not.toContain("old fact");
  expect(body).toContain("forget");
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(NOW.toISOString());
});

test("only the running bot gets it; with none, nothing is queued and the watermark stays", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("a", "fact")]);
  const none = deps({}, []);
  expect(await sendMemoryDigestIfDue(none.d)).toBe(0);
  expect(none.sent).toEqual([]);
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(LAST);
  const one = deps({}, ["teams"]);
  expect(await sendMemoryDigestIfDue(one.d)).toBe(1);
  expect(one.sent.map((m) => m.transport)).toEqual(["teams"]);
});

test("no new rows sends nothing", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  const { d, sent } = deps();
  expect(await sendMemoryDigestIfDue(d)).toBe(0);
  expect(sent).toEqual([]);
});

test("a host without the scheduler lease sends nothing and touches nothing", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("a", "fact")]);
  const { d, sent } = deps({ canRun: () => false });
  expect(await sendMemoryDigestIfDue(d)).toBe(0);
  expect(sent).toEqual([]);
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(LAST);
});

test("not due within a day; the first run only starts the clock", async () => {
  await appendMemories(file, [row("a", "fact")]);
  const { d, sent } = deps();
  expect(await sendMemoryDigestIfDue(d)).toBe(0);
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(NOW.toISOString());
  await appendMemories(file, [row("b", "later", { createdAt: "2026-11-14T10:00:00.000Z" })]);
  expect(await sendMemoryDigestIfDue({ ...d, now: () => new Date("2026-11-15T08:00:00.000Z") })).toBe(0);
  expect(sent).toEqual([]);
  expect(await sendMemoryDigestIfDue({ ...d, now: () => new Date("2026-11-15T09:00:00.000Z") })).toBe(2);
  expect(sent[0]!.body).toContain("later");
  expect(sent[0]!.body).not.toContain("- fact");
});

test("one failed enqueue still delivers to the other bot and keeps the watermark for a retry", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("a", "fact")]);
  const sent: string[] = [];
  const { d } = deps({
    enqueue: async (msg) => { if (msg.transport === "discord") throw new Error("disk full"); sent.push(msg.transport); return "id"; },
  });
  expect(await sendMemoryDigestIfDue(d)).toBe(1);
  expect(sent).toEqual(["teams"]);
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(LAST);
});

test("a lease lost while the selection is awaited queues nothing and keeps the watermark", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("a", "fact")]);
  let held = true;
  const { d, sent } = deps({ canRun: () => held, ownerIds: async () => { held = false; return ["owner-1"]; } });
  expect(await sendMemoryDigestIfDue(d)).toBe(0);
  expect(sent).toEqual([]);
  expect(await getMemoryMeta(file, "lastDigestAt")).toBe(LAST);
});

// #1230: a Dream committed since the last digest rides as one count line, even with nothing new saved.
const dreamAt = async (iso: string, drop: string): Promise<string> => {
  const d = await maybeDream({
    dbFile: file, model: "m", now: () => new Date(iso),
    chat: async () => ({ content: "", toolCalls: [{ name: "drop_memory", args: { id: drop } }] }),
  });
  return d!.runId;
};
const TIDY = "Tidied memory: removed 1 · undo in Persona › Last dream";

test("a dream since the last digest is a tidy-only digest; with new rows it's one more line", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("old", "old fact", { createdAt: "2026-11-01T00:00:00.000Z" })]);
  await dreamAt("2026-11-14T00:00:00.000Z", "old");
  const tidyOnly = deps();
  expect(await sendMemoryDigestIfDue(tidyOnly.d)).toBe(2);
  expect(tidyOnly.sent[0]!.body).toBe(TIDY);
  expect(tidyOnly.sent[0]!.body).not.toContain("old fact");
  expect(tidyOnly.sent[0]!.body).not.toContain("I remembered");

  // Next day: reported once, so only the new row goes out.
  await appendMemories(file, [row("n", "new fact", { createdAt: "2026-11-14T12:00:00.000Z" })]);
  const next = deps({ now: () => new Date("2026-11-15T09:00:00.000Z") });
  expect(await sendMemoryDigestIfDue(next.d)).toBe(2);
  expect(next.sent[0]!.body).not.toContain("Tidied memory");
  expect(next.sent[0]!.body).toContain("Reply \"forget\" with a few of its words, or remove it in Persona.");
});

test("new rows and a dream in the same interval share one digest", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("old", "old fact", { createdAt: "2026-11-01T00:00:00.000Z" }), row("a", "fact")]);
  await dreamAt("2026-11-14T00:00:00.000Z", "old");
  const { d, sent } = deps();
  await sendMemoryDigestIfDue(d);
  expect(sent[0]!.body).toContain("I remembered 1 new thing:");
  expect(sent[0]!.body).toContain(TIDY);
});

test("a dream at or before the watermark is not reported again", async () => {
  await appendMemories(file, [row("x", "x fact", { createdAt: "2026-11-01T00:00:00.000Z" })]);
  await dreamAt(LAST, "x"); // exactly at the watermark: the previous digest's
  await setMemoryMeta(file, "lastDigestAt", LAST);
  expect(await sendMemoryDigestIfDue(deps().d)).toBe(0);
});

test("a dream after now waits for the next digest, and is not reported once undone", async () => {
  await setMemoryMeta(file, "lastDigestAt", LAST);
  await appendMemories(file, [row("y", "y fact", { createdAt: "2026-11-01T00:00:00.000Z" }), row("n", "new fact")]);
  const runId = await dreamAt("2026-11-14T10:00:00.000Z", "y"); // after NOW
  const first = deps();
  expect(await sendMemoryDigestIfDue(first.d)).toBe(2);
  expect(first.sent[0]!.body).toContain("new fact");
  expect(first.sent[0]!.body).not.toContain("Tidied memory");
  await restoreDreamRun(file, runId);
  expect(await sendMemoryDigestIfDue(deps({ now: () => new Date("2026-11-15T10:00:00.000Z") }).d)).toBe(0);
});

test("the first run's watermark starts the clock, so a dream after it is reported next day", async () => {
  await appendMemories(file, [row("old", "old fact", { createdAt: "2026-11-01T00:00:00.000Z" })]);
  expect(await sendMemoryDigestIfDue(deps({ now: () => new Date(LAST) }).d)).toBe(0); // boot: stamps LAST
  await dreamAt("2026-11-13T08:10:00.000Z", "old"); // the startup dream, 10 minutes later
  const { d, sent } = deps();
  expect(await sendMemoryDigestIfDue(d)).toBe(2);
  expect(sent[0]!.body).toBe(TIDY);
});
