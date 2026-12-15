import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// app.relaunch() + app.exit() skip before-quit, so the update relaunch must reap child trees
// itself: it goes through stopCore (#811, #1441), which runs the host's killChildren — the same
// helper its quit hook runs (guarded in packages/host/__test__/live-tasks.test.ts).
test("the update relaunch reaps the same child trees as a normal quit", () => {
  const main = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");
  const relaunch = main.slice(main.indexOf("relaunch: () => {"), main.indexOf("});", main.indexOf("relaunch: () => {")));
  expect(relaunch).toContain("stopCore();");
  expect(main.slice(main.indexOf("stopCore = () => {")).split("};")[0]).toContain("h.killChildren();");
});
