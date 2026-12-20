import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { ConversationCatalog, listChatopsConversations } from "../src/chatops/catalog.js";
import {
  adoptBinding, bindingFor, endBinding, getBinding, insertBinding, materializeBinding, reconnectBinding, removeBinding, setCursor, unlinkBinding,
} from "../src/conversation-bindings.js";
import { ConversationStore } from "../src/chatops/conversation.js";
import { formatSummaryBlock } from "../src/chatops/compact.js";
import { formatCarriedBlock } from "../src/chatops/ambient.js";
import { closeDb, openDb } from "../src/db.js";
import { deleteDesktopChat, getDesktopChat, listDesktopChats, saveDesktopChat } from "../src/desktop-chats.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const files: string[] = [];
const tmpDb = (): string => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-bind-")), "bean.db");
  files.push(file);
  return file;
};
afterEach(() => files.splice(0).forEach(closeDb));
const bind = (file: string, desktopId: string, conversationId = "t1") =>
  insertBinding(openDb(file), { desktopId, surface: "discord", conversationId, ownerId: "u1" });

/** A catalogued owner live thread, adoptable unless a field is overridden. */
function thread(file: string, over: { kind?: "thread" | "dm" | "channel"; owner?: string; live?: boolean; archived?: boolean } = {}): void {
  new ConversationCatalog(file, "discord").upsert({
    conversationId: "t1", place: { kind: over.kind ?? "thread", title: "Fix the build" }, ownerId: over.owner ?? "u1",
    ...(over.live === false ? {} : { live: { cli: "claude", sessionId: "s1" } }),
  });
  if (over.archived) openDb(file).prepare("UPDATE chatops_conversations SET archived_from = 't0'").run();
}

test("a binding round-trips and is found by desktop chat and by conversation", () => {
  const file = tmpDb();
  const b = bind(file, A);
  expect(b).toMatchObject({ desktopId: A, surface: "discord", conversationId: "t1", ownerId: "u1", cursor: 0 });
  expect(b.generation).toMatch(/^[0-9a-f-]{36}$/);
  expect(getBinding(file, A)).toEqual(b);
  expect(bindingFor(file, "discord", "t1")).toEqual(b);
  expect(bindingFor(file, "discord", "t2")).toBeUndefined();
});

test("insertBinding is idempotent for the same pair and throws on any other conflict", () => {
  const file = tmpDb();
  const b = bind(file, A);
  expect(bind(file, A)).toEqual(b);
  expect(() => bind(file, B)).toThrow(/another desktop chat/);
  expect(() => bind(file, A, "t2")).toThrow(/another conversation/);
  // The partial unique index holds even for a direct write.
  expect(() => openDb(file).prepare(
    "INSERT INTO conversation_bindings (desktop_id, surface, conversation_id, owner_id, generation, created_at) VALUES (?, 'discord', 't1', 'u1', 'g2', 'x')",
  ).run(B)).toThrow(/UNIQUE/);
});

test("a tombstone doesn't block a new active binding, and this desktop's tombstone is replaced", () => {
  const file = tmpDb();
  const first = bind(file, A);
  expect(endBinding(openDb(file), "discord", "t1", "reset", "arch-1")).toEqual({ desktopId: A, generation: first.generation });
  expect(getBinding(file, A)).toMatchObject({ ended: "reset", archiveId: "arch-1" });
  expect(bindingFor(file, "discord", "t1")).toBeUndefined();
  expect(endBinding(openDb(file), "discord", "t1", "unlinked")).toBeUndefined();
  const other = bind(file, B);
  expect(bindingFor(file, "discord", "t1")?.desktopId).toBe(B);
  expect(getBinding(file, A)?.ended).toBe("reset");
  // A's tombstone is replaced by a fresh bind elsewhere.
  const again = bind(file, A, "t2");
  expect(again.generation).not.toBe(first.generation);
  expect(getBinding(file, A)).toEqual(again);
  expect(other.ended).toBeUndefined();
});

test("setCursor is monotonic and generation-checked", () => {
  const file = tmpDb();
  const { generation } = bind(file, A);
  expect(setCursor(file, A, generation, 3)).toBe(true);
  expect(setCursor(file, A, generation, 3)).toBe(true);
  expect(setCursor(file, A, generation, 2)).toBe(false);
  expect(setCursor(file, A, "stale", 9)).toBe(false);
  expect(setCursor(file, A, generation, -1)).toBe(false);
  expect(setCursor(file, A, generation, 1.5)).toBe(false);
  expect(getBinding(file, A)?.cursor).toBe(3);
});

test("removeBinding deletes an active or tombstone row; a stale generation is a no-op", () => {
  const file = tmpDb();
  const a = bind(file, A);
  expect(removeBinding(file, A, "stale")).toBe(false);
  expect(getBinding(file, A)).toBeDefined();
  expect(removeBinding(file, A, a.generation)).toBe(true);
  expect(getBinding(file, A)).toBeUndefined();
  const b = bind(file, B);
  endBinding(openDb(file), "discord", "t1", "unlinked");
  expect(removeBinding(file, B, b.generation)).toBe(true);
  expect(getBinding(file, B)).toBeUndefined();
});

test("adoptBinding creates an empty desktop chat and binds it to an owner live thread", () => {
  const file = tmpDb();
  thread(file);
  const now = new Date("2026-12-01T00:00:00.000Z");
  const b = adoptBinding(file, "discord", "t1", "u1", A, now);
  expect(b).toMatchObject({ desktopId: A, conversationId: "t1", ownerId: "u1", createdAt: now.toISOString() });
  expect(getDesktopChat(file, A)).toMatchObject({ title: "Fix the build", itemsJson: "[]", createdAt: now.toISOString() });
  // An existing active binding is returned, with no second chat.
  expect(adoptBinding(file, "discord", "t1", "u1", B, now)).toEqual(b);
  expect(getDesktopChat(file, B)).toBeUndefined();
});

test.each([
  ["a non-owner", { owner: "u2" }],
  ["an archived row", { archived: true }],
  ["a row with no live session", { live: false }],
  ["a DM", { kind: "dm" as const }],
  ["a channel", { kind: "channel" as const }],
])("adoptBinding refuses %s", (_name, over) => {
  const file = tmpDb();
  thread(file, over);
  expect(adoptBinding(file, "discord", "t1", "u1", A)).toBeUndefined();
  expect(getDesktopChat(file, A)).toBeUndefined();
  expect(adoptBinding(file, "discord", "missing", "u1", A)).toBeUndefined();
});

test("adoptBinding re-checks the row before returning an existing binding", () => {
  const file = tmpDb();
  thread(file);
  expect(adoptBinding(file, "discord", "t1", "u1", A)).toBeDefined();
  thread(file, { owner: "u2" }); // owner rotation
  expect(adoptBinding(file, "discord", "t1", "u1", B)).toBeUndefined();
  // The new owner doesn't get the old owner's desktop chat either.
  expect(adoptBinding(file, "discord", "t1", "u2", B)).toBeUndefined();
  expect(getDesktopChat(file, B)).toBeUndefined();
  expect(bindingFor(file, "discord", "t1")?.desktopId).toBe(A);
});

const ADOPTER = join(import.meta.dirname, "fixtures", "binding-adopter.mjs");
const adopt = (file: string, desktopId: string): Promise<{ desktopId: string; generation: string }> =>
  new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [ADOPTER, file, "t1", "u1", desktopId], { stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    proc.stdout.on("data", (d: Buffer) => { text += d.toString(); });
    proc.on("error", reject);
    proc.on("exit", (code) => (code === 0 ? resolve(JSON.parse(text)) : reject(new Error(`adopter exited ${code}`))));
  });

test("two processes adopting one thread at once yield one binding", async () => {
  const file = tmpDb();
  thread(file);
  const [a, b] = await Promise.all([adopt(file, A), adopt(file, B)]);
  expect(a).toEqual(b);
  expect(openDb(file).prepare("SELECT count(*) AS n FROM conversation_bindings").get()).toEqual({ n: 1 });
  expect(openDb(file).prepare("SELECT count(*) AS n FROM desktop_chats").get()).toEqual({ n: 1 });
}, 30_000);

test("deleting or pruning a desktop chat removes its binding", () => {
  const file = tmpDb();
  const old = new Date("2026-01-01T00:00:00.000Z");
  saveDesktopChat(file, { id: A, title: "a", itemsJson: "[]" }, old);
  saveDesktopChat(file, { id: B, title: "b", itemsJson: "[]" }, old);
  bind(file, A, "t1");
  bind(file, B, "t2");
  deleteDesktopChat(file, A);
  expect(getBinding(file, A)).toBeUndefined();
  expect(getBinding(file, B)).toBeDefined();
  listDesktopChats(file, new Date("2026-12-01T00:00:00.000Z"));
  expect(getDesktopChat(file, B)).toBeUndefined();
  expect(getBinding(file, B)).toBeUndefined();
});

test("an existing bean.db without the table or scope_id migrates in place", () => {
  const file = tmpDb();
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE chatops_conversations (conversation_id TEXT NOT NULL, surface TEXT NOT NULL, kind TEXT NOT NULL,
    title TEXT NOT NULL, owner_id TEXT NOT NULL, owner_alt_id TEXT, live_cli TEXT, live_session_id TEXT,
    updated_at TEXT NOT NULL, archived_from TEXT, PRIMARY KEY (conversation_id, surface))`);
  legacy.exec("INSERT INTO chatops_conversations VALUES ('t1', 'discord', 'thread', 'T', 'u1', NULL, NULL, NULL, '2026-10-30T00:00:00.000Z', NULL)");
  legacy.close();
  openDb(file);
  closeDb(file);
  const cat = new ConversationCatalog(file, "discord");
  expect(cat.get("t1")?.scopeId).toBeUndefined();
  cat.upsert({ conversationId: "t1", place: { kind: "thread", title: "T" }, ownerId: "u1", scopeId: "c9" });
  expect(cat.get("t1")?.scopeId).toBe("c9");
  expect(bind(file, A).conversationId).toBe("t1");
});

test("a Discord thread upsert stores its parent channel as scope_id; a later upsert without it keeps it", () => {
  const file = tmpDb();
  const cat = new ConversationCatalog(file, "discord");
  cat.upsert({ conversationId: "t1", place: { kind: "thread", title: "T" }, ownerId: "u1", scopeId: "parent-1" });
  cat.upsert({ conversationId: "t1", place: { kind: "thread", title: "T2" }, ownerId: "u1", live: { cli: "claude" } });
  expect(cat.get("t1")).toMatchObject({ title: "T2", scopeId: "parent-1" });
  expect(listChatopsConversations(file, [{ surface: "discord", ownerId: "u1" }])[0]?.scopeId).toBe("parent-1");
});

test("unlink ends only the current generation, and leaves the log's summary plus its tail (#1580)", () => {
  const file = tmpDb();
  thread(file);
  const b = bind(file, A);
  const log = new ConversationStore(file);
  log.append("t1", { role: "user", content: formatSummaryBlock("we picked option B") });
  log.append("t1", { role: "user", content: "from the desk" }, { surface: "desktop", turnKey: "desktop:x" });
  log.append("t1", { role: "user", content: "Sam: ship it tonight" }, { surface: "discord" });
  log.append("t1", { role: "assistant", content: "Will do." }, { surface: "discord" });
  expect(unlinkBinding(file, A, "stale-generation")).toBe(false);
  expect(getBinding(file, A)?.ended).toBeUndefined();
  expect(unlinkBinding(file, A, b.generation)).toBe(true);
  expect(unlinkBinding(file, A, b.generation)).toBe(false); // already a tombstone
  const ended = getBinding(file, A)!;
  expect(ended.ended).toBe("unlinked");
  expect(bindingFor(file, "discord", "t1")).toBeUndefined();
  const summary = materializeBinding(file, ended);
  expect(summary.startsWith("we picked option B\n\n")).toBe(true);
  expect(summary).toContain("user: from the desk\n\nuser: Sam: ship it tonight\n\nassistant: Will do.");
  expect(summary).not.toContain("[Summary of");
  expect(removeBinding(file, A, ended.generation)).toBe(true);
  expect(getBinding(file, A)).toBeUndefined();
});

test("a /new's tombstone materializes from the archive; the tail stays within the summary cap (#1580)", () => {
  const file = tmpDb();
  thread(file);
  bind(file, A);
  const log = new ConversationStore(file);
  for (let i = 0; i < 40; i++) log.append("t1", { role: "user", content: `line ${i} ${"x".repeat(500)}` }, { surface: "discord" });
  const { archivedId, unbound } = log.clear("t1");
  expect(archivedId).toBeDefined();
  expect(unbound?.desktopId).toBe(A);
  log.append("t1", { role: "user", content: "after the reset" }, { surface: "discord" });
  const ended = getBinding(file, A)!;
  expect(ended).toMatchObject({ ended: "reset", archiveId: archivedId });
  const summary = materializeBinding(file, ended);
  expect(summary).toContain("line 39");
  expect(summary).not.toContain("line 0 ");
  expect(summary).not.toContain("after the reset");
  expect(summary.length).toBeLessThanOrEqual(8000);
  expect(materializeBinding(file, { conversationId: "t1", ended: "reset" })).toBe(""); // no archive: nothing kept
});

test("a chat listing names the thread it's linked to, never a tombstone's (#1580)", () => {
  const file = tmpDb();
  thread(file);
  saveDesktopChat(file, { id: A, title: "desk", itemsJson: "[]" });
  saveDesktopChat(file, { id: B, title: "other", itemsJson: "[]" });
  const b = bind(file, A);
  expect(listDesktopChats(file).find((c) => c.id === A)?.linkedTo).toBe("Fix the build");
  expect(listDesktopChats(file).find((c) => c.id === B)?.linkedTo).toBeUndefined();
  unlinkBinding(file, A, b.generation);
  expect(listDesktopChats(file).find((c) => c.id === A)?.linkedTo).toBeUndefined();
});

test("reconnectBinding (#1581): only the owner's unarchived thread; the cursor starts at the carried block", () => {
  for (const over of [{ owner: "u9", live: false }, { kind: "dm" as const, live: false }, { live: false, archived: true }]) {
    const file = tmpDb();
    thread(file, over);
    expect(reconnectBinding(file, "discord", "t1", "u1", A)).toBeUndefined();
    expect(getBinding(file, A)).toBeUndefined();
  }
  // #1589: an agent-mode Continue's thread (live_cli set) reconnects too.
  const agentMode = tmpDb();
  thread(agentMode, { live: true });
  expect(reconnectBinding(agentMode, "discord", "t1", "u1", A)?.desktopId).toBe(A);
  const file = tmpDb();
  thread(file, { live: false });
  const log = new ConversationStore(file);
  log.append("t1", { role: "user", content: "[Scen]: before" }, { surface: "discord" });
  log.append("t1", { role: "user", content: formatCarriedBlock("user: hi", 1) });
  log.append("t1", { role: "user", content: "[Scen]: after" }, { surface: "discord" });
  const seq = (openDb(file).prepare("SELECT seq FROM chatops_turns WHERE conversation_id = 't1' ORDER BY seq").all() as Array<{ seq: number }>)[1]!.seq;
  const b = reconnectBinding(file, "discord", "t1", "u1", A)!;
  expect(b).toMatchObject({ desktopId: A, conversationId: "t1", ownerId: "u1", cursor: seq });
  expect(getBinding(file, A)?.cursor).toBe(seq);
  // Already bound to another chat: refused loudly, nothing replaced.
  expect(() => reconnectBinding(file, "discord", "t1", "u1", B)).toThrow();
  expect(getBinding(file, B)).toBeUndefined();
  // Compaction folded the carried block away: the cursor starts at 0.
  const bare = tmpDb();
  thread(bare, { live: false });
  expect(reconnectBinding(bare, "discord", "t1", "u1", A)?.cursor).toBe(0);
});
