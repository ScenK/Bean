// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Note } from "@bean/core";
import { NotesPanel } from "../src/renderer/components/notes/NotesPanel.js";

// #1659: an open note's header shows when it was created, and leaves it out when the core doesn't know.
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const thisYear = new Date().getFullYear();
const at = (year: number, month: number, d: number): string => new Date(year, month, d, 12).toISOString();
const short = (iso: string, year?: "numeric"): string => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year });

afterEach(() => { render(null, document.body); vi.unstubAllGlobals(); localStorage.clear(); });

const header = async (extra: Partial<Note>): Promise<string> => {
  const note: Note = { slug: "a", title: "Alpha", body: "text", updated: at(thisYear, 0, 21), version: 2, source: "chat", openCount: 0, starred: false, ...extra };
  const answers: Record<string, unknown> = {
    listNotes: [note], listProjects: [], coreStatus: { kind: "local" },
    handshake: { contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] },
  };
  (window as unknown as { bean: unknown }).bean = new Proxy({}, {
    get: (_t, k: string) => (k.startsWith("on") ? () => () => {} : async () => answers[k]),
  });
  localStorage.setItem("bean.notes.archiveOpen", "1");
  act(() => render(h(NotesPanel, null), document.body));
  await flush();
  await act(async () => { document.querySelector<HTMLElement>(".bean-notes-idx")!.click(); });
  await flush();
  return document.querySelector(".bean-skills-header .bean-skills-description")!.textContent!;
};

it("shows both dates, with the year only when it isn't this one", async () => {
  const created = at(thisYear - 1, 11, 2);
  expect(await header({ created })).toBe(`Saved from chat · v2 · created ${short(created, "numeric")} · updated ${short(at(thisYear, 0, 21))}`);
});

it("leaves an unknown created date out", async () => {
  expect(await header({})).toBe(`Saved from chat · v2 · updated ${short(at(thisYear, 0, 21))}`);
});

it("shows it on an archived note too", async () => {
  const created = at(thisYear, 0, 2);
  expect(await header({ created, archivedAt: at(thisYear, 0, 22) })).toBe(`Archived ${short(at(thisYear, 0, 22))} · created ${short(created)} · v2`);
});
