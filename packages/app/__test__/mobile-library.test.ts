import type { Note, RunRecord } from "@bean/core";
import type { DestinationView } from "@bean/host";
import { describe, expect, it, vi } from "vitest";
import { preview } from "@bean/host";
import { saveNote, toNoteRow, toReports } from "../src/mobile/library.js";

const run = (at: string, over: Partial<RunRecord> = {}): RunRecord => ({
  id: at, startedAt: at, finishedAt: at, status: "ok", digest: "All good.", steps: [{ kind: "chat", ok: true, summary: "" }], ...over,
});
const note = (over: Partial<Note> = {}): Note => ({
  slug: "n1", title: "Trip", body: "# Trip\n- [ ] Book the **ferry**", updated: "2026-01-02T00:00:00Z", version: 3, source: "chat", openCount: 1, starred: false, ...over,
});

describe("toReports", () => {
  it("keeps only the runs with something to read, newest first", () => {
    const { reports } = toReports([{ name: "a", sinks: {} }], { a: { history: [
      run("2026-01-05T00:00:00Z", { quiet: "nothing new" }),
      run("2026-01-04T00:00:00Z", { digest: 'Sprout "a" finished.\n\nNo pending todos.', steps: [] }),
      run("2026-01-03T00:00:00Z", { digest: "Stopped by you at step 1", status: "failed", stopped: true }),
      run("2026-01-02T00:00:00Z", { digest: " " }),
      run("2026-01-01T00:00:00Z", { digest: "", status: "failed", steps: [{ kind: "command", ok: false, summary: "exit 1" }] }),
      run("2026-01-06T00:00:00Z", { status: "needs-attention" }),
    ] } }, []);
    expect(reports.map((r) => [r.at.slice(0, 10), r.status, r.text])).toEqual([
      ["2026-01-06", "attention", "All good."], ["2026-01-01", "failed", "exit 1"],
    ]);
  });

  it("files each sprout under its first destination, the freshest topic first", () => {
    const news = { surface: "discord", conversationId: "42", label: "News" } as DestinationView;
    const { topics, reports } = toReports([
      { name: "code", sinks: { chatops: [{ transport: "discord", alias: "Code" }, { transport: "discord", alias: "News" }] } },
      { name: "news", sinks: { chatops: [{ transport: "discord", channel: "42" }] } },
      { name: "unnamed", sinks: { chatops: [{ transport: "teams", channel: "42" }] } },
      { name: "silent", sinks: { chatops: [{ transport: "discord", alias: "Never ran" }] } },
    ], { code: { history: [run("2026-01-01T00:00:00Z")] }, news: { history: [run("2026-01-02T00:00:00Z")] }, unnamed: { history: [run("2026-01-03T00:00:00Z")] } }, [news]);
    expect(topics).toEqual(["News", "Code"]);
    expect(reports.map((r) => r.topic)).toEqual(["", "News", "Code"]);
  });
});

describe("preview", () => {
  it("reads as plain words", () => {
    expect(preview("# Nightly\n\n---\n> **Two** tests _failed_ in `cart.test.ts`:\n- [x] see [the log](https://x.test)\n| a | b |\n|---|---|\n```\ncode\n```\n1. snake_case stays"))
      .toBe("Two tests failed in cart.test.ts: see the log a b snake_case stays");
    expect(preview("## Only a heading")).toBe("Only a heading");
  });
});

describe("notes", () => {
  it("name a registered project only", () => {
    const projects = [{ name: "my-app", path: "/p/my-app" }];
    expect(toNoteRow(note({ project: "/p/my-app" }), projects)).toMatchObject({ project: "my-app", preview: "Book the ferry", open: 1, version: 3 });
    expect(toNoteRow(note({ project: "/gone" }), projects)).not.toHaveProperty("project");
  });

  const bean = (stored: Note[]) => ({ listNotes: vi.fn(async () => stored), saveNote: vi.fn(async () => "n1") });
  it("save over the version they were read at, keeping project and source", async () => {
    const b = bean([note({ project: "/p" })]);
    expect(await saveNote(b, { slug: "n1", version: 3, title: "Trip", body: "new" })).toEqual({ kind: "saved", slug: "n1", version: 4 });
    expect(b.saveNote).toHaveBeenCalledWith({ title: "Trip", body: "new", project: "/p", source: "chat", slug: "n1", expectedVersion: 3 });
  });

  it.each([
    ["changed", [note({ version: 4 })]], ["archived", [note({ archivedAt: "2026-01-03T00:00:00Z" })]], ["deleted", []],
  ])("never write over a note %s elsewhere", async (what, stored) => {
    const b = bean(stored);
    expect(await saveNote(b, { slug: "n1", version: 3, title: "Trip", body: "new" })).toEqual({ kind: "stale", why: expect.stringContaining(what) });
    expect(b.saveNote).not.toHaveBeenCalled();
  });

  it("tell a race lost inside the core from a failed save, and a landed save from a lost one", async () => {
    const b = bean([note()]);
    const draft = { slug: "n1", version: 3, title: "Trip", body: "new" };
    b.saveNote.mockRejectedValueOnce(new Error("note n1 changed since Bean read it"));
    expect((await saveNote(b, draft)).kind).toBe("stale");
    b.saveNote.mockRejectedValueOnce(new Error("Lost the connection to mac."));
    await expect(saveNote(b, draft)).rejects.toThrow("Lost the connection");
    expect(await saveNote(bean([note({ version: 4, body: "new" })]), draft)).toEqual({ kind: "saved", slug: "n1", version: 4 });
  });
});
