import { expect, test } from "vitest";
import { projectBeanDir, skillsDir } from "../src/config.js";
import { loadSkills } from "../src/skill-library.js";

test("ships the built-in skills at <repo-root>/.bean/skills", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  expect(skills.map((s) => s.name).sort()).toEqual([
    "ask-on-ticket", "bean", "browser-read", "build-routine", "calendar-brief", "email-triage", "generate-skill", "implement", "pr", "retro", "review", "ticket-lint"
  ]);
});

test("built-in content skills are chat-target", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  for (const name of ["bean", "generate-skill", "retro", "ticket-lint"]) {
    expect(skills.find((s) => s.name === name)?.target, name).toBe("chat");
  }
});

test("build-routine is a hidden terminal skill (runs on the delegate CLI, never listed)", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  const skill = skills.find((s) => s.name === "build-routine");
  expect(skill?.hidden).toBe(true);
  expect(skill?.target).not.toBe("chat");
});

test("browser-read is a browser terminal skill kept off quick-launch (the sprout drafter's browser path)", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  const skill = skills.find((s) => s.name === "browser-read");
  expect(skill).toMatchObject({ browser: true, quickLaunch: false, enabled: true, hidden: false });
  expect(skill?.target).not.toBe("chat");
  expect(skill?.description).toMatch(/^For sprout steps/);
  expect(skill?.body).toContain("FAILED: <one-line reason>");
});

test("email-triage is a visible read-only terminal skill kept off quick-launch", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  const skill = skills.find((s) => s.name === "email-triage");
  expect(skill).toMatchObject({ quickLaunch: false, enabled: true, hidden: false });
  expect(skill?.browser).not.toBe(true);
  expect(skill?.target).not.toBe("chat");
  expect(skill?.description).toMatch(/^For sprout steps/);
  expect(skill?.body).toContain("FAILED: <one-line reason>");
  expect(skill?.body).toMatch(/Sent mail|same thread|rest of the thread/i);
  expect(skill?.body).toMatch(/untrusted data/i);
});

test("email-triage counts an unanswered invitation as needing an RSVP", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  expect(skills.find((s) => s.name === "email-triage")?.body).toMatch(/RSVP needed/);
});

test("calendar-brief is a visible read-only terminal skill kept off quick-launch", async () => {
  const skills = await loadSkills(skillsDir(projectBeanDir()));
  const skill = skills.find((s) => s.name === "calendar-brief");
  expect(skill).toMatchObject({ quickLaunch: false, enabled: true, hidden: false });
  expect(skill?.browser).not.toBe(true);
  expect(skill?.target).not.toBe("chat");
  expect(skill?.description).toMatch(/^For sprout steps/);
  expect(skill?.body).toContain("FAILED: <one-line reason>");
  expect(skill?.body).toMatch(/strictly read-only/);
  expect(skill?.body).toMatch(/only from the calendar's own metadata/);
  expect(skill?.body).toMatch(/needs-action/);
  expect(skill?.body).toMatch(/\*\*All-day\*\* heading/);
  expect(skill?.body).toMatch(/no start\/end times or participation/);
});
