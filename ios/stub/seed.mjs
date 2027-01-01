// The stub core's data, the same on every start: ids and words are fixed, times count back from now (old chats are pruned).
//   seed.mjs, with HOME = a fresh home
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  beanDir, ConversationCatalog, createDesktopChat, dbFile, HOME_THREAD_ID, insertHomePost, insertTurn, recordDestination, saveNote,
  saveNoteImage, saveRoutine, saveRoutineStates, routinesDir, routineStateFile,
} from "../../packages/core/dist/index.js";
import { closeDb, openDb, transaction } from "../../packages/core/dist/db.js";

const dir = beanDir();
const file = dbFile(dir);
const project = join(homedir(), "demo");
const ago = (minutes) => new Date(Date.now() - minutes * 60_000);
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const write = (name, value) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2), { mode: 0o600 });

/** A 64 × 64 square of one colour. */
function png() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, Buffer.from([0x3f, 0x8f, 0x5f]))]);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(64).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}
const picture = png();

mkdirSync(join(dir, "skills"), { recursive: true });
mkdirSync(routinesDir(dir), { recursive: true });
mkdirSync(project);
writeFileSync(join(project, "README.md"), "# Demo\n\nThe stub core's project.\n");
writeFileSync(join(project, "picture.png"), picture);
writeFileSync(join(project, "large.png"), picture);
truncateSync(join(project, "large.png"), 9 * 1024 * 1024); // over what a preview may have

// Nothing runs by itself: no check-ins, no memory passes, no bots, and below no sprout with a clock or a source that is on.
write("config.json", { openaiApiKey: "sk-stub", model: "gpt-stub", proactivity: "off", autoMemory: false, webSearch: false, delegateCli: "claude", disabledClis: ["opencode", "codex", "agy"] });
write("clis.json", [{ provider: "claude", models: ["stub-large", "stub-small"] }]);
write("chatops-enabled.json", { enabled: [] });
write("projects.json", [{ name: "demo", path: project }]);
write("discord.json", { ownerId: "100000000000000001", ownerName: "Dev" });
write("skills/draft-reply.md", "---\ntarget: chat\ndescription: Draft a reply\n---\n\n# Draft reply\n\nDraft a short reply.\n");
write("skills/review-pr.md", "---\ndescription: Review a pull request\n---\n\n# Review PR\n\nReview the pull request.\n");

// Two chats just under the 2 MB a saved one may have.
const long = (which) => Array.from({ length: 400 }, (_, n) => ({
  kind: n % 2 ? "reply" : "user", id: `${which}-${n}`, at: ago(2_000 - n).toISOString(), ...(n % 2 ? {} : { source: "typed" }),
  text: `${n % 2 ? "Answer" : "Question"} ${n + 1} of 400. ${"The quick brown fox jumps over the lazy dog. ".repeat(110)}`,
}));
createDesktopChat(file, { id: HOME_THREAD_ID, title: "Home", itemsJson: JSON.stringify(long("home")) }, ago(1_600));
createDesktopChat(file, { id: id(1), title: "A long task chat", itemsJson: JSON.stringify(long("task")) }, ago(1_600));
createDesktopChat(file, { id: id(2), title: "A short task chat", itemsJson: JSON.stringify([
  { kind: "user", id: "short-0", text: "What is in the demo project?", source: "typed", at: ago(60).toISOString() },
  { kind: "reply", id: "short-1", text: "A README and a picture.", at: ago(59).toISOString() },
]) }, ago(59));

// The owner's Discord thread, which had an agent: it can be opened as a chat.
const thread = "200000000000000001";
new ConversationCatalog(file, "discord", () => ago(30)).upsert({
  conversationId: thread, place: { kind: "thread", title: "Fix the demo" }, ownerId: "100000000000000001", live: { cli: "claude", sessionId: id(3) }, scopeId: "200000000000000000",
});
// An ordinary one, which can only be read.
const plain = "200000000000000002";
new ConversationCatalog(file, "discord", () => ago(40)).upsert({
  conversationId: plain, place: { kind: "thread", title: "Lunch on Friday" }, ownerId: "100000000000000001", scopeId: "200000000000000000",
});
const db = openDb(file);
transaction(db, () => {
  insertTurn(db, thread, { role: "user", content: "[Dev]: Can you fix the demo?" }, { surface: "discord" });
  insertTurn(db, thread, { role: "assistant", content: "Done: the README says what it is." }, { surface: "discord" });
  insertTurn(db, plain, { role: "user", content: "[Ann]: Where do we eat?" }, { surface: "discord" });
  insertTurn(db, plain, { role: "assistant", content: "The noodle place has a table." }, { surface: "discord" });
});
recordDestination(file, { surface: "discord", conversationId: "200000000000000000", kind: "channel", platformName: "general", parentName: "Stub server" });

const image = await saveNoteImage(file, picture, () => ago(120));
await saveNote(file, { slug: id(4), title: "Demo ideas", body: `- [ ] Name it\n- [x] Draw it\n\n![The picture](bean-image:${image})\n`, project, source: "manual" }, () => ago(120), { upsert: true });
await saveNote(file, { slug: id(5), title: "Groceries", body: "Milk, tea.", source: "chat" }, () => ago(90), { upsert: true });

const sprouts = [
  { name: "nightly", description: "Checks the demo every night.", enabled: false, cron: "0 22 * * *", group: "stub", steps: [{ kind: "chat", instruction: "Check the demo." }], sinks: { home: {} } },
  // `triggered` = only another sprout, or a person, starts these: on, and still quiet.
  { name: "check-readme", description: "Checks the README.", enabled: true, triggered: true, finalStepDigest: true, projects: [project], steps: [{ kind: "command", command: "echo The README is fine." }], sinks: {} },
  { name: "queue-worker", description: "Works through its queue.", enabled: true, triggered: true, todoDriven: true, finalStepDigest: true, steps: [{ kind: "command", command: "echo The task is done." }], sinks: {} },
];
for (const sprout of sprouts) await saveRoutine(routinesDir(dir), sprout);
const ran = (n, hours, status, digest, more = {}) => ({
  id: id(n), startedAt: ago(hours * 60).toISOString(), finishedAt: ago(hours * 60 - 2).toISOString(), status, digest,
  steps: [{ kind: "chat", ok: status === "ok", summary: digest }], ...more,
});
await saveRoutineStates(routineStateFile(dir), {
  nightly: { lastRun: ago(0).toISOString(), history: [
    ran(10, 12, "ok", "Nothing changed.", { quiet: "Nothing changed." }), ran(11, 36, "failed", "The demo couldn't be read."), ran(12, 60, "ok", "The demo works."),
  ] },
});
insertHomePost(file, { sprout: "nightly", body: "**The demo works.** Both files are there." }, () => id(20), () => ago(50));
insertHomePost(file, { sprout: "nightly", body: "The demo couldn't be read." }, () => id(21), () => ago(40));
closeDb(file);
