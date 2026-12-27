import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { sharedBotDeps } from "../src/chatops/bot-deps.js";
import { mirrorReplyText } from "../src/chatops/quote-block.js";
import { BEAN_GIT_IDENTITY } from "../src/agent-rules.js";
import { configFile, dbFile, loadConfig, outboxDir, routinesDir } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import { saveRoutine } from "../src/routine-store.js";
import { listWorks } from "../src/work-store.js";

test("discord and teams get the same keys; only the surface tag differs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-bot-deps-"));
  writeFileSync(configFile(dir), JSON.stringify({ openaiApiKey: "sk-test", model: "m" }));
  const config = await loadConfig(configFile(dir), dir);
  const discord = sharedBotDeps({ dir, builtinDir: dir, surface: "discord", config });
  const teams = sharedBotDeps({ dir, builtinDir: dir, surface: "teams", config });

  expect(Object.keys(teams).sort()).toEqual(Object.keys(discord).sort());
  expect(Object.keys(teams.routines).sort()).toEqual(Object.keys(discord.routines).sort());
  for (const [deps, surface] of [[discord, "discord"], [teams, "teams"]] as const) {
    expect(deps.reminders?.transport).toBe(surface);
    expect(deps.send?.transport).toBe(surface);
    expect(deps.routines.transport).toBe(surface);
    expect(deps.catalog?.surface).toBe(surface);
    // Per-surface decisions never come from the shared slice.
    for (const key of ["roles", "cards", "recordDelegateRun", "findDelegateRun"]) expect(deps).not.toHaveProperty(key);
    for (const key of ["recipients", "sprouts"]) expect(deps.routines).not.toHaveProperty(key);
  }

  await teams.routines.notifyOwner("hi");
  const [file] = readdirSync(outboxDir(dir)).filter((f) => f.endsWith(".json"));
  expect(JSON.parse(readFileSync(join(outboxDir(dir), file!), "utf8"))).toMatchObject({ transport: "teams", body: "hi" });
});

test("a bot process commits as the configured identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-bot-deps-git-"));
  writeFileSync(configFile(dir), JSON.stringify({ openaiApiKey: "sk-test", gitName: "Sprout", gitEmail: "s@x" }));
  const saved = { ...BEAN_GIT_IDENTITY };
  try {
    sharedBotDeps({ dir, builtinDir: dir, surface: "discord", config: await loadConfig(configFile(dir), dir) });
    expect(BEAN_GIT_IDENTITY).toMatchObject({ GIT_AUTHOR_NAME: "Sprout", GIT_COMMITTER_EMAIL: "s@x" });
  } finally {
    Object.assign(BEAN_GIT_IDENTITY, saved);
  }
});

test("an owner-DM exchange is enqueued, silent, to the other bot's owner DM only when it's reachable (#1188)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-bot-deps-mirror-"));
  writeFileSync(configFile(dir), JSON.stringify({ openaiApiKey: "sk-test" }));
  const config = await loadConfig(configFile(dir), dir);
  const files = () => { try { return readdirSync(outboxDir(dir)).filter((f) => f.endsWith(".json")); } catch { return []; } };
  const discord = sharedBotDeps({ dir, builtinDir: dir, surface: "discord", config });
  const teams = sharedBotDeps({ dir, builtinDir: dir, surface: "teams", config });

  // Neither the Teams owner DM nor Discord is configured: nothing to reach, nothing enqueued.
  discord.onOwnerExchange!("done", "Great.");
  await new Promise((r) => setTimeout(r, 50));
  expect(files()).toEqual([]);

  writeFileSync(join(dir, "teams.json"), JSON.stringify({ ownerId: "29:owner" }));
  writeFileSync(join(dir, "teams-conversations.json"), JSON.stringify({
    "a:dm": { conversation: { id: "a:dm", conversationType: "personal" }, user: { id: "29:owner" }, bot: { id: "28:bot" } },
  }));
  discord.onOwnerExchange!("done", "Great.");
  await vi.waitFor(() => expect(files()).toHaveLength(1));
  const msg = JSON.parse(readFileSync(join(outboxDir(dir), files()[0]!), "utf8"));
  expect(msg).toMatchObject({ transport: "teams", mirror: true, body: "> 📱 **You, on Discord**\n> done\n\nGreat." });
  expect(msg).not.toHaveProperty("channel");
  expect(msg).not.toHaveProperty("context");

  // A reply-to-message (#1306): its ↩️ block, escaped and capped at 300, heads the same message.
  discord.onOwnerExchange!("yes", "On it.", { fromName: "Bean", byBean: true, text: `*plan* ${"x".repeat(400)}`, at: 1 });
  await vi.waitFor(() => expect(files()).toHaveLength(2));
  const bodies = files().map((f) => JSON.parse(readFileSync(join(outboxDir(dir), f), "utf8")).body as string);
  const quoted = bodies.find((b) => b.startsWith("> ↩️"))!;
  expect(quoted).toMatch(/^> ↩️ \*\*Replying to Bean\*\*\n> \\\*plan\\\* x+…\(full text on your Mac\)\n\n> 📱 \*\*You, on Discord\*\*\n> yes\n\nOn it\.$/);
  expect(/ (x+)…/.exec(quoted)?.[1]).toHaveLength(300 - "*plan* ".length);

  // A delegate's settled message (#1188): no words of the owner's, a header over Bean's own text.
  discord.onOwnerExchange!("", "Partly checked.");
  await vi.waitFor(() => expect(files()).toHaveLength(3));
  const all = files().map((f) => JSON.parse(readFileSync(join(outboxDir(dir), f), "utf8")).body as string);
  expect(all).toContain("> 📱 **Task result, on Discord**\n\nPartly checked.");
  expect(mirrorReplyText("> 📱 **Task result, on Discord**\n\nPartly checked.")).toBe("Partly checked.");

  // The Teams bot targets Discord, which still has no owner: nothing more.
  teams.onOwnerExchange!("hi", "");
  await new Promise((r) => setTimeout(r, 50));
  expect(files()).toHaveLength(3);
});

test("a task queued from chat gets a work with its sprout's project; an answer to a plain sprout gets none (#1777)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-bot-deps-work-"));
  try {
    const steps = [{ kind: "delegate" as const, instruction: "x", project: "/w/bean" }];
    await saveRoutine(routinesDir(dir), { name: "drain", enabled: true, cron: "0 9 * * *", todoDriven: true, steps, sinks: {} });
    await saveRoutine(routinesDir(dir), { name: "plain", enabled: true, cron: "0 9 * * *", steps, sinks: {} });
    writeFileSync(join(dir, "projects.json"), JSON.stringify([{ name: "Bean", path: "/w/bean" }]));
    writeFileSync(configFile(dir), JSON.stringify({ openaiApiKey: "sk-test" }));
    const deps = sharedBotDeps({ dir, builtinDir: dir, surface: "discord", config: await loadConfig(configFile(dir), dir) });
    await deps.queueTodo!("drain", "one");
    await deps.queueTodoDispatch!({ routine: "drain", text: "two", answer: true }, {});
    await deps.queueTodoDispatch!({ routine: "plain", text: "yes", answer: true }, {});
    const works = listWorks(openDb(dbFile(dir))).items;
    expect(works.map((w) => [w.title, w.project]).sort()).toEqual([["one", "Bean"], ["two", "Bean"]]);
  } finally {
    closeDb(dbFile(dir));
    rmSync(dir, { recursive: true, force: true });
  }
});
