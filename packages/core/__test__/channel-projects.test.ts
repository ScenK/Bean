import { mkdirSync, mkdtempSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import {
  canonicalProjectPath, claimScopeNotice, effectiveSproutProjects, isSkillAllowedForProject, isSproutAllowed, makeChannelProjects,
  parseExposeCommand, partitionSkillsForChannel, resolveChannelProjects, scopedOptions,
} from "../src/chatops/channel-projects.js";
import { makeRoles } from "../src/chatops/roles.js";
import { recordDestination, setAlias } from "../src/destinations.js";
import type { Routine, RoutineStep } from "../src/routine-store.js";
import type { Project } from "../src/types.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "bean-chanproj-"));
const db = (): string => join(tmp(), "bean.db");

// Real folders so realpath canonicalization is exercised (macOS tmpdir is itself a symlink).
const root = canonicalProjectPath(tmp());
const W = join(root, "w");
const APP = join(W, "app");
const API = join(root, "api");
const OTHER = join(root, "other");
for (const d of [APP, join(APP, "sub"), API, OTHER]) mkdirSync(d, { recursive: true });

const registry: Project[] = [
  { name: "w", path: W },
  { name: "app", path: APP, skills: ["ship"] },
  { name: "api", path: API, skills: ["ship", "migrate"] },
];

test("grant store: canonical paths, per surface + scope, set replaces, revoke", () => {
  const path = db();
  const discord = makeChannelProjects(path, "discord");
  expect(discord.list("chan")).toEqual([]);
  expect(discord.grant("chan", `${APP}//`)).toBe(true);
  expect(discord.grant("chan", APP)).toBe(false);
  const link = join(tmp(), "link");
  symlinkSync(API, link);
  expect(discord.grant("chan", link)).toBe(true);
  expect(discord.list("chan")).toEqual([API, APP]); // <root>/api sorts before <root>/w/app
  expect(discord.list("other-chan")).toEqual([]);
  expect(makeChannelProjects(path, "teams").list("chan")).toEqual([]);
  discord.set("chan2", [W, `${W}/`]);
  expect(discord.listAll()).toEqual([
    { scopeId: "chan", projectPath: API }, { scopeId: "chan", projectPath: APP }, { scopeId: "chan2", projectPath: W },
  ]);
  expect(discord.revoke("chan", `${link}/`)).toBe(true);
  expect(discord.revoke("chan", link)).toBe(false);
  discord.set("chan", []);
  expect(discord.list("chan")).toEqual([]);
});

test("table is added to an existing bean.db without touching its data", () => {
  const path = db();
  const raw = new DatabaseSync(path);
  raw.exec("CREATE TABLE chatops_admins (surface TEXT, scope_id TEXT, user_id TEXT, name TEXT, granted_at TEXT, PRIMARY KEY (surface, scope_id, user_id))");
  raw.exec("INSERT INTO chatops_admins VALUES ('discord', 'c', 'u', 'U', 'x')");
  raw.close();
  const store = makeChannelProjects(path, "discord");
  expect(store.grant("c", APP)).toBe(true);
  const check = new DatabaseSync(path);
  expect(check.prepare("SELECT COUNT(*) AS n FROM chatops_admins").get()).toEqual({ n: 1 });
  check.close();
});

test("resolveChannelProjects fails closed and drops grants no longer registered", () => {
  expect(resolveChannelProjects([], registry)).toEqual([]);
  expect(resolveChannelProjects([`${API}/`, APP, OTHER, join(root, "gone")], registry).map((p) => p.name)).toEqual(["app", "api"]);
  expect(resolveChannelProjects([APP], [])).toEqual([]);
});

test("a grant never follows a symlink left at a moved project's old path", () => {
  const base = canonicalProjectPath(tmp());
  const a = join(base, "a");
  const b = join(base, "b");
  mkdirSync(a);
  mkdirSync(b);
  const store = makeChannelProjects(db(), "discord");
  store.grant("chan", a);
  renameSync(a, join(base, "a-moved"));
  symlinkSync(b, a);
  // A left the registry; B (never granted) is now what the old path resolves to.
  expect(resolveChannelProjects(store.list("chan"), [{ name: "b", path: b }])).toEqual([]);
  // A registry entry naming the old path (now a link to B) doesn't match either.
  expect(resolveChannelProjects(store.list("chan"), [{ name: "a", path: a }])).toEqual([]);
});

test("partitionSkillsForChannel classifies against the full registry before filtering", () => {
  const skills = [{ name: "notes" }, { name: "ship" }, { name: "migrate" }, { name: "solo" }];
  const full = [...registry, { name: "other", path: OTHER, skills: ["solo"] }];
  const byName = (r: { global: { name: string }[]; project: { name: string }[] }) =>
    ({ global: r.global.map((s) => s.name), project: r.project.map((s) => s.name) });
  // No grants: only global skills; "solo" (linked only to an ungranted project) never reads as global.
  expect(byName(partitionSkillsForChannel(skills, full, []))).toEqual({ global: ["notes"], project: [] });
  expect(byName(partitionSkillsForChannel(skills, full, resolveChannelProjects([APP], full))))
    .toEqual({ global: ["notes"], project: ["ship"] });
  expect(byName(partitionSkillsForChannel(skills, full, resolveChannelProjects([API], full))))
    .toEqual({ global: ["notes"], project: ["ship", "migrate"] });
});

test("isSkillAllowedForProject needs an allowed target that owns a project-specific skill", () => {
  const allowed = resolveChannelProjects([APP, W], registry);
  expect(isSkillAllowedForProject("ship", `${APP}/`, registry, allowed)).toBe(true);
  expect(isSkillAllowedForProject("ship", W, registry, allowed)).toBe(false); // allowed, but doesn't own it
  expect(isSkillAllowedForProject("ship", API, registry, allowed)).toBe(false); // owns it, not allowed
  expect(isSkillAllowedForProject("migrate", APP, registry, allowed)).toBe(false);
  expect(isSkillAllowedForProject("notes", W, registry, allowed)).toBe(true); // global
  expect(isSkillAllowedForProject("notes", OTHER, registry, allowed)).toBe(false); // unregistered
  expect(isSkillAllowedForProject("notes", APP, registry, [])).toBe(false);
});

const sprout = (steps: RoutineStep[], extra: Partial<Routine> = {}): Routine =>
  ({ name: "s", enabled: true, cron: "0 9 * * *", steps, sinks: {}, ...extra }) as Routine;
const names = (r: Routine): string[] | undefined => effectiveSproutProjects(r, registry)?.map((p) => p.name);

test("effectiveSproutProjects pins every delegate/command step to its innermost registered project", () => {
  expect(names(sprout([
    { kind: "delegate", instruction: "x", project: join(APP, "sub") },
    { kind: "command", command: "true", project: `${API}/` },
    { kind: "chat", instruction: "sum" },
  ]))).toEqual(["app", "api"]);
  expect(names(sprout([{ kind: "command", command: "true", project: W }]))).toEqual(["w"]);
  // Declared projects count too, on top of the step folders.
  expect(names(sprout([{ kind: "delegate", instruction: "x", project: APP }], { projects: [`${API}/`] }))).toEqual(["app", "api"]);
  expect(names(sprout([{ kind: "chat", instruction: "x" }]))).toEqual([]);
});

test("effectiveSproutProjects rejects Scratch, unregistered and ancestor folders, and command watches", () => {
  expect(names(sprout([{ kind: "delegate", instruction: "x" }], { projects: [APP] }))).toBeUndefined();
  expect(names(sprout([{ kind: "command", command: "true" }]))).toBeUndefined();
  expect(names(sprout([{ kind: "delegate", instruction: "x", project: OTHER }], { projects: [APP] }))).toBeUndefined();
  expect(names(sprout([{ kind: "delegate", instruction: "x", project: root }]))).toBeUndefined();
  expect(names(sprout([{ kind: "delegate", instruction: "x", project: `${API}lication` }]))).toBeUndefined();
  expect(names(sprout([{ kind: "chat", instruction: "x" }], { watch: { kind: "command", command: "ls" }, steps: [] } as Partial<Routine>)))
    .toBeUndefined();
});

test("isSproutAllowed: every touched project granted, at least one, declared labels can't widen it", () => {
  const two = sprout([
    { kind: "delegate", instruction: "x", project: APP },
    { kind: "command", command: "true", project: API },
  ]);
  expect(isSproutAllowed(two, registry, resolveChannelProjects([APP], registry))).toBe(false);
  expect(isSproutAllowed(two, registry, resolveChannelProjects([APP, API], registry))).toBe(true);
  expect(isSproutAllowed(two, registry, [])).toBe(false);
  // Granting the parent project doesn't cover a step in a nested registered project.
  expect(isSproutAllowed(sprout([{ kind: "delegate", instruction: "x", project: APP }]), registry, resolveChannelProjects([W], registry))).toBe(false);
  const declared = sprout([{ kind: "delegate", instruction: "x", project: API }], { projects: [APP] });
  expect(isSproutAllowed(declared, registry, resolveChannelProjects([APP], registry))).toBe(false);
  expect(isSproutAllowed(sprout([{ kind: "chat", instruction: "x" }]), registry, resolveChannelProjects([APP], registry))).toBe(false);
  expect(isSproutAllowed(sprout([{ kind: "chat", instruction: "x" }], { projects: [APP] }), registry, resolveChannelProjects([APP], registry))).toBe(true);
});

test("parseExposeCommand: expose / unexpose with the rest as the name, optional slash", () => {
  expect(parseExposeCommand("expose My App")).toEqual({ kind: "expose", name: "My App" });
  expect(parseExposeCommand("/UNEXPOSE  web ")).toEqual({ kind: "unexpose", name: "web" });
  expect(parseExposeCommand("expose")).toEqual({ kind: "expose", name: "" });
  expect(parseExposeCommand("exposed the bug")).toBeUndefined();
  expect(parseExposeCommand("please expose web")).toBeUndefined();
});

test("scopedOptions: exposed projects plus global and owned skills, never another project's", () => {
  const skills = [{ name: "lint" }, { name: "ship" }, { name: "migrate" }];
  expect(scopedOptions([APP], registry, skills)).toEqual({ projects: [registry[1]], skills: [{ name: "lint" }, { name: "ship" }] });
  expect(scopedOptions([], registry, skills)).toEqual({ projects: [], skills: [{ name: "lint" }] });
});

test("claimScopeNotice: once per surface, lists admin chats with no open project", () => {
  const file = db();
  const roles = makeRoles({ dbPath: file, surface: "discord", ownerId: "o", ownerName: "Scen" });
  roles.addAdmins("c1", [{ id: "a", name: "A" }]);
  roles.addAdmins("c2", [{ id: "a", name: "A" }]);
  makeChannelProjects(file, "discord").grant("c1", W);
  const notice = claimScopeNotice(file, "discord");
  expect(notice).toContain("<#c2>");
  expect(notice).not.toContain("c1");
  expect(notice).toContain("`expose <project>`");
  expect(claimScopeNotice(file, "discord")).toBeUndefined();
  // Teams has no admin chats here: claimed silently, and never fires later.
  expect(claimScopeNotice(file, "teams")).toBeUndefined();
  makeRoles({ dbPath: file, surface: "teams", ownerId: "o", ownerName: "Scen" }).addAdmins("t1", [{ id: "a", name: "A" }]);
  expect(claimScopeNotice(file, "teams")).toBeUndefined();
});

test("claimScopeNotice: a Teams chat is named by its Settings label, an unseen one by its id", () => {
  const file = db();
  const roles = makeRoles({ dbPath: file, surface: "teams", ownerId: "o", ownerName: "Scen" });
  roles.addAdmins("19:a@thread", [{ id: "a", name: "A" }]);
  roles.addAdmins("19:b@thread", [{ id: "a", name: "A" }]);
  recordDestination(file, { surface: "teams", conversationId: "19:a@thread", kind: "group", platformName: "CAT Sync" });
  expect(setAlias(file, { surface: "teams", conversationId: "19:a@thread" }, "cat-sync", () => []).ok).toBe(true);
  const notice = claimScopeNotice(file, "teams")!;
  expect(notice).toContain("**cat-sync**");
  expect(notice).not.toContain("19:a@thread");
  expect(notice).toContain("`19:b@thread`");
  expect(notice).toContain("Settings → Channel projects");
});
