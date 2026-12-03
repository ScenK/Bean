import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { canonicalProjectPath, makeChannelProjects, makeRoles, recordDestination, type Project } from "@bean/core";
import { buildChannelProjectHandlers } from "../src/channel-projects.js";
import { REMOTE_OPS } from "../src/remote.js";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "bean-chan-proj-"));
  const file = join(root, "bean.db");
  const alpha = join(root, "alpha");
  const beta = join(root, "beta");
  mkdirSync(alpha);
  mkdirSync(beta);
  let registry: Project[] = [{ name: "alpha", path: alpha }, { name: "beta", path: beta }];
  recordDestination(file, { surface: "discord", conversationId: "c1", kind: "channel", platformName: "ops", parentName: "Guild" });
  recordDestination(file, { surface: "discord", conversationId: "t1", kind: "thread", platformName: "a thread" });
  recordDestination(file, { surface: "teams", conversationId: "dm1", kind: "dm" });
  makeRoles({ dbPath: file, surface: "teams", ownerId: "o" }).addAdmins("19:chan@thread.tacv2", [{ id: "u1", name: "Ana" }]);
  const h = buildChannelProjectHandlers({ dbFile: file, loadProjects: async () => registry });
  return { file, alpha, beta, h, drop: (path: string) => { registry = registry.filter((p) => p.path !== path); } };
}

test("list shows channel scopes (seen channels + admin-only ones), never threads or DMs", async () => {
  const { h } = setup();
  expect(await h.list()).toEqual([
    { surface: "discord", scopeId: "c1", label: "ops", detail: "Discord · Guild · channel", projectPaths: [] },
    { surface: "teams", scopeId: "19:chan@thread.tacv2", label: "19:chan@thread.tacv2", detail: "Teams", projectPaths: [] },
  ]);
});

test("set replaces a channel's grants, live in the store the bots read; a removed project drops out", async () => {
  const { file, alpha, beta, h, drop } = setup();
  const rows = await h.set("discord", "c1", [alpha, beta, alpha]);
  expect(rows.find((r) => r.scopeId === "c1")?.projectPaths).toEqual([alpha, beta]);
  expect(makeChannelProjects(file, "discord").list("c1")).toEqual([canonicalProjectPath(alpha), canonicalProjectPath(beta)].sort());
  drop(beta);
  expect((await h.list()).find((r) => r.scopeId === "c1")?.projectPaths).toEqual([alpha]);
  await h.set("discord", "c1", []);
  expect(makeChannelProjects(file, "discord").list("c1")).toEqual([]);
});

test("set refuses malformed input, unknown channels and unregistered paths", async () => {
  const { alpha, h } = setup();
  await expect(h.set("slack", "c1", [])).rejects.toThrow(/malformed/);
  await expect(h.set("discord", "", [])).rejects.toThrow(/malformed/);
  await expect(h.set("discord", "c1", [1])).rejects.toThrow(/malformed/);
  await expect(h.set("discord", "nope", [alpha])).rejects.toThrow(/isn't known/);
  await expect(h.set("discord", "t1", [alpha])).rejects.toThrow(/isn't known/);
  await expect(h.set("discord", "c1", ["/etc"])).rejects.toThrow(/isn't registered/);
  await expect(h.set("teams", "c1", [alpha])).rejects.toThrow(/isn't known/);
});

test("the remote ops take exactly a surface, a scope id and a list of paths", () => {
  const ok = (...args: unknown[]): boolean => REMOTE_OPS.channelProjectsSet!.args.every((g, i) => g(args[i]));
  expect(REMOTE_OPS.channelProjectsList!.args).toEqual([]);
  expect(ok("discord", "c1", ["/a"])).toBe(true);
  expect(ok("slack", "c1", ["/a"])).toBe(false);
  expect(ok("teams", 1, [])).toBe(false);
  expect(ok("teams", "c1", "/a")).toBe(false);
});
