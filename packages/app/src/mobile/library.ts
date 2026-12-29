import type { Note, Project, Routine, RoutineChatopsSink } from "@bean/core";
import { plainLines, preview, PREVIEW_MAX, type DestinationView, type RoutineStateView } from "@bean/host";
import { stripIpcPrefix } from "../renderer/shared/remote-refusal.js";
import { answer } from "./native.js";
import type { NoteRow, Report, SaveNoteResult } from "./wire.js";

// The Sprouts and Notes tabs' half of the page: plain reads and writes over window.bean, no page state.

/** The name the owner gave a sprout's destination; "" for a member's DM or a channel nobody named. */
const labelOf = (sink: RoutineChatopsSink | undefined, destinations: readonly DestinationView[]): string =>
  sink?.alias ?? destinations.find((d) => d.surface === sink?.transport && d.conversationId === sink?.channel)?.label ?? "";

type Run = RoutineStateView["history"][number];
/** What a run left to read, or "" — a quiet run, one the owner stopped (neither reached a channel either),
 * or a queue that had nothing in it. */
function readable(run: Run): string {
  if (run.quiet !== undefined || run.stopped) return "";
  if (run.status === "ok" && run.steps.length === 0 && run.digest.endsWith("No pending todos.")) return "";
  return run.digest.trim() || (run.status === "ok" ? "" : run.steps.findLast((s) => !s.ok)?.summary.trim() ?? "");
}

const STATUS = { ok: "ok", failed: "failed", "needs-attention": "attention" } as const;

export function toReports(
  routines: readonly Pick<Routine, "name" | "sinks">[], states: Record<string, Pick<RoutineStateView, "history">>, destinations: readonly DestinationView[],
): { topics: string[]; reports: Report[] } {
  const reports = routines.flatMap(({ name, sinks }) => {
    const topic = labelOf(sinks.chatops?.[0], destinations);
    return (states[name]?.history ?? []).flatMap((run): Report[] => {
      const text = readable(run);
      return text ? [{
        id: run.id ?? `${name} ${run.startedAt}`, sprout: name, topic, at: run.finishedAt || run.startedAt, status: STATUS[run.status], text, preview: preview(text),
      }] : [];
    });
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { topics: [...new Set(reports.map((r) => r.topic))].filter(Boolean), reports };
}

export function toNoteRow(n: Note, projects: readonly Project[]): NoteRow {
  const project = projects.find((p) => p.path === n.project)?.name;
  return {
    slug: n.slug, title: n.title, preview: (plainLines(n.body, 1)[0] ?? "").slice(0, PREVIEW_MAX), body: n.body, version: n.version,
    updated: n.updated, ...(project ? { project } : {}), starred: n.starred, open: n.openCount,
  };
}

/** Saves against the stored note, never over a version the text wasn't based on. */
export async function saveNote(
  bean: Pick<Window["bean"], "listNotes" | "saveNote">, { slug, version, title, body }: { slug?: string; version?: number; title: string; body: string },
): Promise<SaveNoteResult> {
  if (!slug) return { kind: "saved", slug: await bean.saveNote({ title, body, source: "manual" }), version: 1 };
  const now = (await bean.listNotes({ includeArchived: true })).find((n) => n.slug === slug);
  const stale = (what: string): SaveNoteResult => ({ kind: "stale", why: `This note was ${what} somewhere else since you opened it.` });
  if (!now) return stale("deleted");
  if (now.archivedAt) return stale("archived");
  // Nothing to write, or a retry of a save whose answer was lost.
  if (now.title === title.trim() && now.body === body) return { kind: "saved", slug, version: now.version };
  if (version === undefined || now.version !== version) return stale("changed");
  try {
    await bean.saveNote({ title, body, project: now.project, source: now.source, slug, expectedVersion: version });
  } catch (err) {
    if (stripIpcPrefix(err).includes("changed since")) return stale("changed"); // core's NoteChangedError
    throw err;
  }
  return { kind: "saved", slug, version: version + 1 };
}

answer("reports", async () => {
  const [routines, states] = await Promise.all([window.bean.routinesList(), window.bean.routinesState()]);
  const byId = routines.some((r) => r.sinks.chatops?.[0]?.channel !== undefined);
  return toReports(routines, states, byId ? await window.bean.destinationsList().catch(() => []) : []);
});
answer("listNotes", async () => {
  // A broken project registry still lists notes.
  const [notes, known] = await Promise.all([window.bean.listNotes(), window.bean.listProjects().catch(() => [])]);
  return notes.map((n) => toNoteRow(n, known));
});
answer("noteImage", async ({ path }) => (await window.bean.noteImage(path.replace(/^bean-image:/, ""))) ?? null);
answer("saveNote", (a) => saveNote(window.bean, a));
answer("starNote", ({ slug, on }) => window.bean.starNote(slug, on));
answer("archiveNote", ({ slug }) => window.bean.archiveNote(slug));
