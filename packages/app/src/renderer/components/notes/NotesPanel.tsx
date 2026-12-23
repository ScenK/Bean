import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { projectsByName } from "@bean/core/project-select";
import { Markdown } from "../../shared/Markdown.js";
import { storeNoteImageFiles, useResolvedNoteBody } from "../../shared/note-images.js";
import { imageFileGuard } from "../../shared/chat-types.js";
import { PanelEmptyState } from "../../shared/PanelEmptyState.js";
import { ListFoldToggle, useListFold } from "../../shared/ListFold.js";
import type { Note, Project } from "@bean/core";
import { useNewShortcut } from "../../shared/new-shortcut.js";
import { coreOffline, coreStatusNow, useCoreStatus } from "../../shared/core-status.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useOnAttached } from "../../shared/core-read.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { ReadFailed } from "../../shared/ReadFailed.js";

type Mode = "view" | "edit" | "add";

// Which project groups are folded shut, by project path ("" = General). A view preference, so
// it lives in the renderer's own localStorage rather than ~/.bean — no IPC channel, and a lost
// value just unfolds everything.
const COLLAPSED_KEY = "bean.notes.collapsedGroups";
const STARRED_KEY = "starred";
// The Archive group folds the other way round: shut unless the user opened it (absent = folded).
const ARCHIVE_KEY = "archive";
const ARCHIVE_OPEN_KEY = "bean.notes.archiveOpen";

// The colored spine is what carries project identity in the index-dense list, which is why the
// group labels can stay whisper-quiet. Indexed by the project's position in the registry rather
// than a hash of its path: stable across renames, and adjacent projects never collide.
const SPINES = ["#4c7dd9", "#3fa87a", "#b06ad0", "#d98b2b", "#3fa2b8", "#c0566d"];

function loadCollapsed(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** A note body rendered with its bean-image refs resolved to the stored images. */
function NoteBody({ body, onToggleTask }: { body: string; onToggleTask?: (index: number) => void }) {
  return <Markdown text={useResolvedNoteBody(body)} onToggleTask={onToggleTask} />;
}

const imageFiles = (files: Iterable<File> | undefined): File[] => [...(files ?? [])].filter((f) => f.type.startsWith("image/"));

// Reuses the Skills panel anatomy (and its bean-skills-* styles): list left, detail right.
export function NotesPanel() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [listFolded, toggleListFold] = useListFold("bean.notes.listFolded");
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<Mode>("view");
  const [query, setQuery] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState<Note[] | undefined>(undefined);
  const [viewVersion, setViewVersion] = useState<Note | undefined>(undefined);
  const [collapsed, setCollapsed] = useState<string[]>(loadCollapsed);
  const [archiveOpen, setArchiveOpen] = useState<boolean>(() => {
    try { return localStorage.getItem(ARCHIVE_OPEN_KEY) === "1"; } catch { return false; }
  });
  // Bumped whenever the editor switches drafts, so an image upload that finishes after the
  // user moved on can't splice its ref into a different note at stale offsets.
  const draftGen = useRef(0);
  // #1533: the #1529 notice only when the core doesn't run notes; while it's away the list and any open
  // editor stay up with writes disabled, and the list is read again on reattach.
  const support = useCapabilities().support("listNotes");
  const core = useCoreStatus();
  const away = coreAwayText(core);
  // The version an edit started from (#1541), taken when editing begins: a focus refresh under an open editor
  // can't move it, so a save over someone else's newer version is refused instead of silently replacing it.
  const [baseVersion, setBaseVersion] = useState<number | undefined>(undefined);
  const [conflict, setConflict] = useState(false);
  const canWrite = support === "yes" && !away;
  /** The list read: undefined until the first answer, then the last failure's message (or ""). */
  const [loadError, setLoadError] = useState<string | undefined>(undefined);

  const refresh = async (): Promise<Note[]> => {
    const [nextNotes, nextProjects] = await Promise.all([
      window.bean.listNotes({ includeArchived: true }),
      window.bean.listProjects().catch(() => []), // a broken registry still lists notes
    ]);
    setLoadError("");
    setNotes(nextNotes);
    setProjects(nextProjects);
    setSelectedSlug((prev) => (prev && nextNotes.some((n) => n.slug === prev) ? prev : undefined));
    return nextNotes;
  };

  /** A list read whose failure is said with Retry, never shown as "No notes yet". */
  const load = (): void => { refresh().catch((err: unknown) => setLoadError(stripIpcPrefix(err) || "Couldn't load notes.")); };

  // A write to a note archived or deleted elsewhere (a bot, another window) fails in core;
  // re-sync the list and say what happened instead of showing the raw IPC error.
  const reportWriteError = async (slug: string, err: unknown): Promise<void> => {
    const list = await refresh().catch(() => undefined);
    const now = list?.find((n) => n.slug === slug);
    setSaveError(
      // core NoteChangedError (#1541): a write based on a version that's no longer the latest — the list now shows it.
      stripIpcPrefix(err).includes("changed since") ? "This note changed meanwhile — it now shows the latest; try again."
      : list && !now ? `This note was deleted elsewhere${mode === "edit" ? " — Save keeps your text as a new note" : ""}.`
        : now?.archivedAt ? "This note was archived elsewhere — restore it to edit."
          : err instanceof Error ? err.message : String(err),
    );
  };

  useEffect(() => {
    // A chat (Continue in chat), bot or sprout can update a note while the window sits open;
    // catch up on focus. Drafts live in their own state, so an open editor is untouched.
    const onFocus = (): void => { if (!coreOffline(coreStatusNow())) load(); };
    onFocus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useOnAttached(() => load());

  const selected = notes.find((n) => n.slug === selectedSlug);
  const projectName = (path?: string): string | undefined =>
    path ? (projects.find((p) => p.path === path)?.name ?? path) : undefined;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? notes.filter((n) => n.title.toLowerCase().includes(q) || n.body.toLowerCase().includes(q)) : notes;
  }, [notes, query]);

  // Starred notes first as their own group, then by project (A–Z), General last;
  // notes sorted A–Z by title within a group. A star that only floated a note inside its own
  // project group would stay buried under the groups above it — the point of starring is to be
  // above everything, so starred notes leave their project group entirely.
  // `key` is the project path, not the display name: names are neither unique nor stable, and
  // one could even be "General" — folding is keyed off this, so it has to identify the group.
  // STARRED_KEY can't collide: project paths are absolute.
  // Archived notes leave every other group for the Archive group, pinned last.
  const groups = useMemo(() => {
    const byTitle = (a: Note, b: Note) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    const out: { key: string; label: string; notes: Note[] }[] = [];
    const live = filtered.filter((n) => !n.archivedAt);
    const starred = live.filter((n) => n.starred);
    if (starred.length > 0) out.push({ key: STARRED_KEY, label: "★ Starred", notes: starred.sort(byTitle) });
    const rest = live.filter((n) => !n.starred);
    for (const p of projectsByName(projects)) {
      const own = rest.filter((n) => n.project === p.path);
      if (own.length > 0) out.push({ key: p.path, label: p.name, notes: own.sort(byTitle) });
    }
    const general = rest.filter((n) => !n.project || !projects.some((p) => p.path === n.project));
    if (general.length > 0) out.push({ key: "", label: "General", notes: general.sort(byTitle) });
    const archived = filtered.filter((n) => n.archivedAt);
    if (archived.length > 0) out.push({ key: ARCHIVE_KEY, label: "Archive", notes: archived.sort(byTitle) });
    return out;
  }, [filtered, projects]);

  const snippet = (body: string): string => {
    const line = body.split("\n").map((l) => l.trim()).find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("![")) ?? "";
    return line.length > 90 ? `${line.slice(0, 90)}…` : line;
  };

  const spineColor = (n: Note): string => {
    const i = projects.findIndex((p) => p.path === n.project);
    return i < 0 ? "var(--bean-border)" : SPINES[i % SPINES.length]!;
  };

  const dayOf = (iso?: string): string =>
    iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
  const shortDay = (n: Note): string => dayOf(n.updated);
  /** An open note's header: "created Dec 2", with the year when it isn't this one. An unknown date says nothing. */
  const dated = (label: string, iso?: string): string => {
    if (!iso) return "";
    const year = new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric";
    return `${label} ${new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year })}`;
  };

  const metaLine = (n: Note): string => {
    const day = n.updated ? new Date(n.updated).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    return [day, `v${n.version}`, n.source === "chat" ? "from chat" : "yours"].filter(Boolean).join(" · ");
  };

  const toggleStar = async (n: Note): Promise<void> => {
    try {
      await window.bean.starNote(n.slug, !n.starred);
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleGroup = (key: string): void => {
    if (key === ARCHIVE_KEY) {
      setArchiveOpen((prev) => {
        try {
          if (prev) localStorage.removeItem(ARCHIVE_OPEN_KEY); else localStorage.setItem(ARCHIVE_OPEN_KEY, "1");
        } catch { /* private mode / quota: fold still works this session */ }
        return !prev;
      });
      return;
    }
    setCollapsed((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch { /* private mode / quota: fold still works this session */ }
      return next;
    });
  };

  const select = (slug: string): void => {
    draftGen.current += 1;
    setSelectedSlug(slug); setMode("view"); setSaveError(undefined); setConflict(false);
    setHistory(undefined); setViewVersion(undefined);
  };

  const openHistory = async (): Promise<void> => {
    if (!selected) return;
    if (history) { setHistory(undefined); setViewVersion(undefined); return; }
    try {
      const versions = await window.bean.noteHistory(selected.slug);
      setHistory(versions.reverse()); // newest first
      setViewVersion(undefined);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const restoreVersion = async (v: Note): Promise<void> => {
    if (!selected) return;
    try {
      // Rollback = save the old content as a new version; nothing is destroyed.
      await window.bean.saveNote({
        title: v.title, body: v.body, project: selected.project, slug: selected.slug, source: selected.source,
        expectedVersion: selected.version,
      });
      setHistory(undefined);
      setViewVersion(undefined);
      await refresh();
      setSelectedSlug(selected.slug);
    } catch (err) {
      await reportWriteError(selected.slug, err);
    }
  };

  const startEdit = (): void => {
    if (!selected) return;
    draftGen.current += 1;
    setDraftTitle(selected.title);
    setDraftBody(selected.body);
    setBaseVersion(selected.version);
    setSaveError(undefined);
    setConflict(false);
    setMode("edit");
  };

  const startAdd = (): void => {
    if (!canWrite) return; // the New shortcut too
    draftGen.current += 1;
    setDraftTitle("");
    setDraftBody("");
    setSaveError(undefined);
    setConflict(false);
    setMode("add");
  };
  useNewShortcut(startAdd);

  /** A finished write: the editor closes even if the list read after it fails (that read says so with Retry). */
  const saved = (slug: string): void => {
    setSelectedSlug(slug);
    setMode("view");
    setSaveError(undefined);
    setConflict(false);
    setHistory(undefined); setViewVersion(undefined); // Save as new: the old note's history isn't this one's
    load();
  };

  const save = async (): Promise<void> => {
    let slug: string;
    try {
      slug = await window.bean.saveNote(
        mode === "edit" && selected
          ? { title: draftTitle, body: draftBody, project: selected.project, slug: selected.slug, source: selected.source,
            ...(baseVersion !== undefined ? { expectedVersion: baseVersion } : {}) }
          : { title: draftTitle, body: draftBody, source: "manual" },
      );
    } catch (err) {
      // core NoteChangedError: someone saved a newer version since this edit began.
      if (mode === "edit" && selected && stripIpcPrefix(err).includes("changed since")) { setSaveError(undefined); setConflict(true); return; }
      if (mode === "edit" && selected) await reportWriteError(selected.slug, err);
      else setSaveError(err instanceof Error ? err.message : String(err));
      return;
    }
    saved(slug);
  };

  // The conflict banner's ways out: take the newer version into the editor (the draft is dropped), or keep the
  // draft as a new note beside it.
  const reloadDraft = async (): Promise<void> => {
    const gen = draftGen.current;
    const now = (await refresh().catch(() => undefined))?.find((n) => n.slug === selectedSlug);
    if (gen !== draftGen.current) return; // the editor moved on (another note, a new draft) meanwhile
    if (!now) { setSaveError("Couldn't reload this note — try again."); return; }
    draftGen.current += 1;
    setDraftTitle(now.title);
    setDraftBody(now.body);
    setBaseVersion(now.version);
    setConflict(false);
    setSaveError(undefined);
  };
  const saveAsNew = async (): Promise<void> => {
    try {
      saved(await window.bean.saveNote({ title: draftTitle, body: draftBody, project: selected?.project, source: "manual" }));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  // Archive is reversible, so no confirm; the note stays selected and shows its archived view.
  const archive = async (): Promise<void> => {
    if (!selected) return;
    try {
      await window.bean.archiveNote(selected.slug);
      setHistory(undefined); setViewVersion(undefined); setSaveError(undefined);
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const restore = async (): Promise<void> => {
    if (!selected) return;
    try {
      await window.bean.restoreNote(selected.slug);
      setSaveError(undefined);
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const purge = async (): Promise<void> => {
    if (!selected) return;
    const versions = selected.version === 1 ? "its only version" : `all ${selected.version} versions`;
    const routine = selected.slug.startsWith("routine-") ? " Its sprout will create a new note on its next run." : "";
    if (!confirm(`Delete "${selected.title}" permanently? This removes ${versions} and can't be undone.${routine}`)) return;
    try {
      await window.bean.purgeNote(selected.slug);
      setSelectedSlug(undefined);
      setSaveError(undefined);
      await refresh();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  const setProject = async (path: string | undefined): Promise<void> => {
    if (!selected) return;
    try {
      await window.bean.saveNote({
        title: selected.title, body: selected.body, project: path, slug: selected.slug, source: selected.source,
        expectedVersion: selected.version, // #1541: a list still loading after a save can't write the old body back
      });
      await refresh();
    } catch (err) {
      await reportWriteError(selected.slug, err);
    }
  };

  const toggleTask = async (index: number): Promise<void> => {
    if (!selected) return;
    let seen = -1;
    const lines = selected.body.split("\n").map((line) => {
      const m = line.match(/^(\s*[-*]\s+)\[([ xX])\]/);
      if (!m) return line;
      seen += 1;
      if (seen !== index) return line;
      return line.replace(/\[[ xX]\]/, m[2] === " " ? "[x]" : "[ ]");
    });
    try {
      const slug = await window.bean.saveNote({
        title: selected.title, body: lines.join("\n"), project: selected.project, slug: selected.slug, source: selected.source,
        expectedVersion: selected.version,
      });
      await refresh();
      setSelectedSlug(slug);
    } catch (err) {
      await reportWriteError(selected.slug, err);
    }
  };

  // Continue = a new chat (a used chat on screen is left as is); Add = the chat on screen, sent to
  // whoever it's talking to (its live agent, else Bean).
  const continueInChat = (here = false): void => {
    if (!selected) return;
    window.bean.runInChat(
      `Let's pick up where we left off on "${selected.title}".`,
      `Continue: ${selected.title}`,
      selected.slug,
      here,
    );
  };

  // 2b: one line per note — spine, title, count-or-date. Only the selected row spends vertical
  // space, lifting into a card with its snippet, meta and Continue action.
  const noteRow = (n: Note) => {
    const on = selectedSlug === n.slug;
    const archived = n.archivedAt !== undefined;
    return (
      <div
        key={n.slug}
        class={`bean-notes-idx${on ? " bean-notes-idx--on" : ""}${archived ? " bean-notes-idx--archived" : ""}`}
        onClick={() => select(n.slug)}
      >
        <div class="bean-notes-idx-line">
          <span class="bean-notes-spine" style={{ background: spineColor(n) }} />
          <span class="bean-notes-idx-title">{n.title}</span>
          {archived ? (
            <span class="bean-notes-idx-date" title="Archived">{dayOf(n.archivedAt)}</span>
          ) : (<>
          <button
            type="button"
            class={`bean-notes-star bean-notes-idx-star${n.starred ? " bean-notes-star--on" : ""}`}
            title={n.starred ? "Unstar note" : "Star note"}
            aria-pressed={n.starred}
            disabled={!canWrite}
            onClick={(e) => { e.stopPropagation(); void toggleStar(n); }}
          >
            {"\u2605"}
          </button>
          {n.openCount > 0 ? (
            <span class="bean-notes-idx-open" title={`${n.openCount} open question(s)`}>{n.openCount}</span>
          ) : (
            <span class="bean-notes-idx-date">{shortDay(n)}</span>
          )}
          </>)}
        </div>
        {on ? (
          <>
            <div class="bean-notes-idx-snippet">{snippet(n.body) || "(empty)"}</div>
            <div class="bean-notes-idx-foot">
              <span>{metaLine(n)}</span>
              <span class="bean-skills-spacer" />
              {archived ? null : (
                <button
                  type="button"
                  class="bean-notes-idx-continue"
                  onClick={(e) => { e.stopPropagation(); continueInChat(); }}
                >
                  Continue {"\u2197"}
                </button>
              )}
            </div>
          </>
        ) : null}
      </div>
    );
  };

  // Paste/drop an image into the editor: bytes go to note_images, a bean-image ref goes in at
  // the cursor. Non-image pastes/drops fall through to the textarea's default behavior.
  const insertImages = async (el: HTMLTextAreaElement, files: File[]): Promise<void> => {
    const { selectionStart: start, selectionEnd: end } = el;
    const gen = draftGen.current;
    const { refs, error } = await storeNoteImageFiles(files, (type, size) => imageFileGuard(type, size));
    if (gen !== draftGen.current) return;
    setSaveError(error);
    if (refs.length === 0) return;
    const text = `${refs.join("\n")}\n`;
    setDraftBody((prev) => prev.slice(0, start) + text + prev.slice(end));
  };

  const editor = (
    <>
      <input
        class="bean-input bean-input--boxed bean-notes-title"
        type="text"
        placeholder="Note title"
        value={draftTitle}
        onInput={(e) => setDraftTitle((e.target as HTMLInputElement).value)}
      />
      <textarea
        class="bean-skills-editor"
        placeholder={"## Summary\n\n## Key ideas\n\n## Open questions\n- [ ] …\n\nPaste or drop images"}
        value={draftBody}
        onInput={(e) => setDraftBody((e.target as HTMLTextAreaElement).value)}
        onPaste={(e) => {
          const files = imageFiles([...(e.clipboardData?.items ?? [])].map((i) => i.getAsFile()).filter((f): f is File => f !== null));
          if (files.length === 0) return;
          e.preventDefault();
          void insertImages(e.currentTarget as HTMLTextAreaElement, files);
        }}
        onDragOver={(e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); }}
        onDrop={(e) => {
          // Always swallow file drops: the default would navigate the window to the file.
          if (!e.dataTransfer?.types.includes("Files")) return;
          e.preventDefault();
          const files = imageFiles(e.dataTransfer.files);
          if (files.length > 0) void insertImages(e.currentTarget as HTMLTextAreaElement, files);
        }}
      />
      {saveError ? <div class="bean-status bean-status--error">{saveError}</div> : null}
      {conflict ? (
        <div class="bean-status bean-status--error bean-notes-conflict">
          Changed {core.kind === "remote" ? `on ${core.host}` : "elsewhere"} — Reload or Save as new.{" "}
          <button type="button" class="bean-btn bean-btn--ghost" disabled={!canWrite} onClick={() => void reloadDraft()}>Reload</button>
          <button type="button" class="bean-btn bean-btn--ghost" disabled={!canWrite} onClick={() => void saveAsNew()}>Save as new</button>
        </div>
      ) : null}
      <div class="bean-card-actions">
        <button type="button" class="bean-btn" onClick={() => void save()}>Save</button>
        <button type="button" class="bean-btn bean-btn--ghost" onClick={() => { draftGen.current += 1; setMode("view"); setSaveError(undefined); setConflict(false); }}>Cancel</button>
      </div>
    </>
  );

  // An older remote core without `listNotes`: an empty list would read as "your notes are gone".
  if (support === "no") return <PanelEmptyState message="Notes stay on the core's machine — open them there." />;

  return (
    <div class={listFolded ? "bean-skills bean-skills--folded" : "bean-skills"}>
      <ListFoldToggle folded={listFolded} onToggle={toggleListFold} listId="bean-notes-list" />
      <div class="bean-skills-list" id="bean-notes-list">
        <div class="bean-skills-search">
          <input
            type="text"
            class="bean-skills-search-input"
            placeholder="Search notes"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
        </div>
        <div class="bean-skills-list-label">All notes · {notes.filter((n) => !n.archivedAt).length}</div>
        {away ? <div class="bean-skills-description" role="status">{away}</div> : null}
        {loadError ? <ReadFailed message={loadError} retry={load} /> : null}
        {notes.length === 0 && loadError !== "" ? (
          loadError ? null : <div class="bean-panel-empty">Loading notes…</div>
        ) : notes.length === 0 ? (
          <div class="bean-panel-empty">No notes yet — save a talk from chat, or add one below.</div>
        ) : filtered.length === 0 ? (
          <div class="bean-panel-empty">No notes match "{query}".</div>
        ) : (
          groups.map((g) => {
            // A search that matched inside a folded group would show nothing, so a live query
            // overrides the fold; the stored state is untouched and returns when the query
            // clears. Folding is disabled meanwhile — a click that silently rearranged the list
            // only once the query cleared would look like it had done nothing.
            const searching = query.trim() !== "";
            const open = searching || (g.key === ARCHIVE_KEY ? archiveOpen : !collapsed.includes(g.key));
            return (
              <div key={g.key}>
                <button
                  type="button"
                  class="bean-skills-list-label bean-skills-list-label--toggle bean-notes-group"
                  aria-expanded={open}
                  disabled={searching}
                  title={searching ? "Clear the search to fold groups" : undefined}
                  onClick={() => toggleGroup(g.key)}
                >
                  <span class="bean-notes-group-caret">{open ? "\u25be" : "\u25b8"}</span>
                  {g.label}
                  <span class="bean-notes-group-count">{g.notes.length}</span>
                </button>
                {open ? g.notes.map(noteRow) : null}
              </div>
            );
          })
        )}
        <span class="bean-skills-spacer" />
        <button type="button" class="bean-btn" disabled={!canWrite} onClick={startAdd}>+ New note</button>
        <div class="bean-skills-path">Stored in ~/.bean/bean.db — searchable, yours to edit</div>
      </div>
      <fieldset class="bean-skills-detail bean-notes-detail" disabled={!canWrite}>
        {mode === "add" ? editor : null}
        {/* No `selected` check: a note deleted elsewhere mid-edit keeps the draft (Save makes a new note). */}
        {mode === "edit" ? editor : null}
        {mode === "view" && selected?.archivedAt ? (
          <>
            <div class="bean-skills-header">
              <div class="bean-skills-header-main">
                <div class="bean-skills-title-row">
                  <div class="bean-skills-title">{selected.title}</div>
                  {selected.project ? <span class="bean-skills-tag">{projectName(selected.project)}</span> : null}
                </div>
                <div class="bean-skills-description bean-notes-archived-meta">
                  {/* ISO strings compare chronologically; a routine sink can still update an archived note. */}
                  {[
                    dated("Archived", selected.archivedAt), dated("created", selected.created),
                    selected.updated > selected.archivedAt ? dated("updated", selected.updated) : "", `v${selected.version}`,
                  ].filter(Boolean).join(" · ")}
                </div>
              </div>
            </div>
            <div class="bean-skills-preview-box bean-notes-body">
              <NoteBody body={selected.body} />
            </div>
            {saveError ? <div class="bean-status bean-status--error">{saveError}</div> : null}
            <div class="bean-card-actions">
              <button type="button" class="bean-btn bean-notes-restore" onClick={() => void restore()}>Restore</button>
              <span class="bean-skills-spacer" />
              <button type="button" class="bean-btn bean-btn--ghost bean-notes-purge" onClick={() => void purge()}>Delete permanently…</button>
            </div>
          </>
        ) : null}
        {mode === "view" && selected && !selected.archivedAt ? (
          <>
            <div class="bean-skills-header">
              <div class="bean-skills-header-main">
                <div class="bean-skills-title-row">
                  <button
                    type="button"
                    class={`bean-notes-star${selected.starred ? " bean-notes-star--on" : ""}`}
                    title={selected.starred ? "Unstar note" : "Star note"}
                    aria-pressed={selected.starred}
                    onClick={() => void toggleStar(selected)}
                  >
                    {"\u2605"}
                  </button>
                  <div class="bean-skills-title">{selected.title}</div>
                  {selected.project ? <span class="bean-skills-tag">{projectName(selected.project)}</span> : null}
                </div>
                <div class="bean-skills-description">
                  {selected.source === "chat" ? "Saved from chat" : "Written by you"} ·{" "}
                  <a
                    href="#"
                    class="bean-notes-version-link"
                    title={selected.version > 1 ? "Show version history" : "No prior versions"}
                    onClick={(e) => { e.preventDefault(); void openHistory(); }}
                  >
                    v{selected.version}
                  </a>
                  {[dated("created", selected.created), dated("updated", selected.updated)].filter(Boolean).map((d) => ` · ${d}`)}
                </div>
              </div>
              <button type="button" class="bean-btn" title="Open a new chat on this note" onClick={() => continueInChat()}>💬 Continue in chat</button>
              <button type="button" class="bean-btn" title="Bring this note into the chat on screen" onClick={() => continueInChat(true)}>↩ Add to current chat</button>
            </div>

            <div class="bean-skills-projects">
              <div class="bean-field-label">PROJECT</div>
              {projects.length === 0 ? (
                <div class="bean-skills-description">No projects configured.</div>
              ) : (
                <div class="bean-skills-project-chips">
                  {projects.map((p) => {
                    const on = selected.project === p.path;
                    return (
                      <button
                        key={p.path}
                        type="button"
                        class={`bean-skills-project-chip${on ? " bean-skills-project-chip--on" : ""}`}
                        onClick={() => void setProject(on ? undefined : p.path)}
                      >
                        {on ? "✓ " : ""}{p.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {history ? (
              <div class="bean-skills-projects">
                <div class="bean-field-label">VERSIONS</div>
                {history.length === 0 ? (
                  <div class="bean-skills-description">No prior versions.</div>
                ) : (
                  <div class="bean-skills-project-chips">
                    {history.map((v) => (
                      <button
                        key={v.version}
                        type="button"
                        class={`bean-skills-project-chip${viewVersion?.version === v.version ? " bean-skills-project-chip--on" : ""}`}
                        onClick={() => setViewVersion(viewVersion?.version === v.version ? undefined : v)}
                      >
                        v{v.version} · {v.updated ? new Date(v.updated).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : ""}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {viewVersion ? (
              <>
                <div class="bean-skills-description">
                  Viewing v{viewVersion.version} — "{viewVersion.title}"
                </div>
                <div class="bean-skills-preview-box bean-notes-body">
                  <NoteBody body={viewVersion.body} />
                </div>
                <div class="bean-card-actions">
                  <button type="button" class="bean-btn" onClick={() => void restoreVersion(viewVersion)}>
                    Restore this version
                  </button>
                  <button type="button" class="bean-btn bean-btn--ghost" onClick={() => setViewVersion(undefined)}>
                    Back to current
                  </button>
                </div>
              </>
            ) : (
              <div class="bean-skills-preview-box bean-notes-body">
                <NoteBody body={selected.body} onToggleTask={(i) => void toggleTask(i)} />
              </div>
            )}

            {saveError ? <div class="bean-status bean-status--error">{saveError}</div> : null}
            <div class="bean-card-actions">
              <button type="button" class="bean-btn bean-btn--ghost" onClick={startEdit}>Edit note</button>
              <span class="bean-skills-spacer" />
              <button type="button" class="bean-btn bean-btn--ghost bean-notes-archive" onClick={() => void archive()}>Archive</button>
            </div>
          </>
        ) : null}
        {mode === "view" && !selected ? (
          <PanelEmptyState message="Select a note to view it, or add a new one." />
        ) : null}
      </fieldset>
    </div>
  );
}
