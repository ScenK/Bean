// Pure logic of the Library (#1789): its filters, what a card says, and how pages join.
import type { WorkListFilter, WorkPage, WorkRow } from "@bean/core";
import { closedBy, dayText } from "./desk.js";
import { sizeText } from "./work-page.js";

export type LibraryFilter = Pick<WorkListFilter, "project" | "q" | "kind" | "undeclared" | "sort">;
export const KINDS: readonly { kind?: NonNullable<LibraryFilter["kind"]>; label: string }[] = [
  { label: "All" }, { kind: "accepted", label: "Accepted" }, { kind: "reports", label: "Reports" }, { kind: "decisions", label: "Decisions" },
  { kind: "auto", label: "Closed by itself" }, { kind: "unfinished", label: "Not finished" },
];

/** The pages read so far as one, and the filter they answer. */
export interface LibraryList { filter: LibraryFilter; pages: number; page: WorkPage }
export function addPage(held: LibraryList | undefined, filter: LibraryFilter, page: WorkPage): LibraryList {
  if (!held) return { filter, pages: 1, page };
  const have = new Set(held.page.items.map((w) => w.id));
  return { filter, pages: held.pages + 1, page: { ...page, items: [...held.page.items, ...page.items.filter((w) => !have.has(w.id))] } };
}

/** A bigger image isn't loaded for a card. */
const CARD_IMAGE_MAX_BYTES = 1024 * 1024;
export const cardImage = (w: WorkRow): string | undefined => (w.thumb && w.thumb.bytes <= CARD_IMAGE_MAX_BYTES ? w.thumb.fileId : undefined);

/** The line under a card's title. A replaced report goes by its own day: when it closed is in how it closed. */
export function cardLine(w: WorkRow, sized: boolean): string {
  const at = (w.closeReason === "replaced" ? w.leg?.finishedAt : undefined) ?? w.closedAt ?? w.updatedAt;
  return [dayText(at), w.project ?? "No project", closedBy(w), sized && w.bytes ? sizeText(w.bytes) : undefined].filter(Boolean).join(" · ");
}

export const hiddenText = (n: number): string => `${n.toLocaleString("en-US")} with no ending set ${n === 1 ? "is" : "are"} hidden.`;

/** What an empty list says; `all` = the button that drops the project filter. */
export function emptyText({ q, kind, project }: LibraryFilter): { text: string; all?: string } {
  const where = project === undefined ? "" : ` in ${project}`;
  const all = project === undefined ? {} : { all: q ? "Search all projects" : "Show all projects" };
  if (q) return { text: `Nothing matches "${q}"${where}.`, ...all };
  if (kind) return { text: `Nothing under "${KINDS.find((k) => k.kind === kind)!.label}"${where}.`, ...all };
  return project === undefined ? { text: "Finished work is kept here." } : { text: `Nothing finished${where} yet.`, ...all };
}
