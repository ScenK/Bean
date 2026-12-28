import { useEffect, useRef, useState } from "preact/hooks";
import { PERSONA_TAGS, type Persona, type PersonaTag } from "@bean/core/persona";
import type { DreamDigest, Memory, Project } from "@bean/core";
import { memorySections, OWNER_CATEGORY, OWNER_PIN_LIMIT } from "@bean/core/memory";
import { projectsByName } from "@bean/core/project-select";
import type { MemoryBatch } from "@bean/host";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useCoreRead } from "../../shared/core-read.js";
import { coreOffline, coreStatusNow, useCoreStatus } from "../../shared/core-status.js";
import { ReadFailed } from "../../shared/ReadFailed.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { RecentView } from "./RecentView.js";

const ago = (iso: string): string => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
};

/** Below this many owner rows, one flat list (category shown per row) beats a page of headings. */
const FLAT_BELOW = 8;

const SAMPLE_VOICE = "“Done — left two notes on the retry loop. Want me to open the PR?”";

type Mode = "view" | "edit";

interface MemoryView { mem: Memory[]; projs: Project[]; batch?: MemoryBatch; dream?: DreamDigest; owners?: string[] }

/** The latest forget (#1846). `undo` only when it deleted every row it asked for: Undo must not bring back a
 * fact something else deleted. */
interface Forgot { rows: Memory[]; line: string; undo: boolean; busy?: boolean; error?: string }

const forgotLine = (rows: Memory[], gone: number, from?: string): string => {
  if (from === undefined) return gone ? `Forgot "${rows[0]!.text}"` : `"${rows[0]!.text}" was already gone`;
  const facts = `${rows.length} ${rows.length === 1 ? "fact" : "facts"} from ${from}`;
  return gone === rows.length ? `Forgot ${facts}` : `Forgot ${gone} of ${facts} · the rest were already gone`;
};

/** The memory reads (#1533): only `listMemories` is required — a failed optional read shows less, never
 * holds the panel on "Loading". */
const loadMemory = async (): Promise<MemoryView> => {
  const [mem, projs, batch, dream, owners] = await Promise.all([
    window.bean.listMemories(),
    window.bean.listProjects().catch(() => [] as Project[]), // a broken registry still shows the rest
    window.bean.getMemoryBatch().catch(() => undefined),
    window.bean.getLastDream().catch(() => undefined),
    window.bean.memoryOwnerIds().catch(() => undefined),
  ]);
  return { mem, projs, batch, dream, owners };
};

export function PersonaPanel() {
  const [recent, setRecent] = useState(false);
  const [mode, setMode] = useState<Mode>("view");
  const [draftName, setDraftName] = useState("");
  const [draftTags, setDraftTags] = useState<PersonaTag[]>([]);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [catDraft, setCatDraft] = useState<{ id: string; value: string } | undefined>(undefined);
  const [memError, setMemError] = useState<string | undefined>(undefined);
  const [forgot, setForgot] = useState<Forgot | undefined>(undefined);
  const [forgetError, setForgetError] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [dreamDetails, setDreamDetails] = useState<{ before: string[]; after?: string }[] | undefined>(undefined);
  const [dreamNote, setDreamNote] = useState<string | undefined>(undefined);
  const justRef = useRef<HTMLDivElement>(null);
  const addedIds = useRef(new Set<string>());
  /** Rows added here that no read has returned yet: a refresh (even one sent before the add) keeps them. */
  const pendingAdds = useRef(new Set<string>());
  /** Rows with text typed here that isn't stored yet: a refresh keeps the typed text over the stored one. */
  const drafts = useRef(new Set<string>());
  const shownRows = useRef<Memory[]>([]);

  const caps = useCapabilities();
  const away = coreAwayText(useCoreStatus());
  // #1529's notice only when the core doesn't run the edits; "unknown" (cold start) shows neither it
  // nor the memory controls, and a core that's away keeps what's open with writes disabled.
  const editSupport = caps.support("savePersona");
  const memSupport = caps.support("listMemories");
  const readOnly = editSupport === "no";
  const canEdit = editSupport === "yes" && !away;
  const canWriteMem = memSupport === "yes" && !away && !forgot?.busy;

  const personaRead = useCoreRead("getPersona", () => window.bean.getPersona());
  const memRead = useCoreRead("listMemories", loadMemory);
  const persona = personaRead.state === "ready" ? personaRead.value : undefined;
  const memView = memRead.state === "ready" ? memRead.value : undefined;
  const projects = memView?.projs ?? [];
  const ownerIds = memView?.owners ?? [];
  const batch = memView?.batch;
  const dream = memView?.dream;
  useEffect(() => {
    if (!memView) return;
    for (const m of memView.mem) pendingAdds.current.delete(m.id); // stored: the reads have it from here
    setMemories((prev) => {
      const local = new Map(prev.filter((m) => drafts.current.has(m.id) || pendingAdds.current.has(m.id)).map((m) => [m.id, m]));
      return [
        ...memView.mem.map((m) => (drafts.current.has(m.id) ? local.get(m.id) ?? m : m)),
        ...[...local.values()].filter((m) => pendingAdds.current.has(m.id)),
      ];
    });
  }, [memView]);
  const refresh = async (): Promise<void> => {
    if (coreOffline(coreStatusNow())) return; // the reattach reads again
    personaRead.reload();
    if (memSupport !== "no") memRead.reload();
  };

  // Automatic memory saves silently (#1214) — this is its receipt: refetch on focus so a
  // batch that landed while it was open shows up, then bring "Just remembered" into view.
  // useCoreRead reads again on every reattach.
  const reloads = useRef(refresh);
  reloads.current = refresh;
  useEffect(() => {
    const load = (): void => { void reloads.current(); };
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  useEffect(() => { if (batch) justRef.current?.scrollIntoView({ block: "nearest" }); }, [batch?.at]);

  // Recent follows what is saved meanwhile. A failed read waits for its Retry (or the reattach).
  const poll = useRef(() => {});
  poll.current = () => { if (!away && memRead.state === "ready" && !memRead.refreshing) void memRead.reload(); };
  useEffect(() => {
    if (!recent) return;
    poll.current();
    const t = setInterval(() => poll.current(), 5000);
    return () => clearInterval(t);
  }, [recent]);

  const startEdit = (): void => {
    if (!persona) return;
    setDraftName(persona.name);
    setDraftTags([...persona.tags]);
    setSaveError(undefined);
    setMode("edit");
  };

  const cancelEdit = (): void => {
    setMode("view");
    setSaveError(undefined);
  };

  const toggleTag = (tag: PersonaTag): void => {
    setDraftTags((prev) => {
      if (prev.includes(tag)) return prev.length > 1 ? prev.filter((t) => t !== tag) : prev;
      return [...prev, tag];
    });
  };

  const save = async (): Promise<void> => {
    try {
      await window.bean.savePersona({ name: draftName.trim(), tags: draftTags });
      await refresh();
      setMode("view");
      setSaveError(undefined);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  // Every write is per-row (update/delete/append) — never a whole-list replace, which would
  // silently drop a fact auto-remember or a chatops bot saved while this panel was open.
  const run = async (op: () => Promise<unknown>): Promise<void> => {
    try { await op(); setMemError(undefined); }
    catch (err) { setMemError(err instanceof Error ? err.message : String(err)); }
  };
  shownRows.current = memories;
  const editMemory = (id: string, text: string): void => {
    drafts.current.add(id);
    setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, text } : m)));
  };
  const commitMemory = (m: Memory): void => {
    void run(async () => {
      await window.bean.updateMemory(m.id, m.text);
      // Stored: a refresh may show the core's copy again — unless more was typed since.
      if (shownRows.current.find((x) => x.id === m.id)?.text === m.text) drafts.current.delete(m.id);
    });
  };
  const reloadMemories = async (): Promise<void> => {
    if (!coreOffline(coreStatusNow())) await memRead.reload(); // else the reattach reads again
  };
  /** `from` = the channel a bulk forget empties. */
  const forget = async (rows: Memory[], from?: string): Promise<void> => {
    const ids = rows.map((m) => m.id);
    setForgetError(undefined);
    setMemories((prev) => prev.filter((m) => !ids.includes(m.id)));
    try {
      const gone = await window.bean.deleteMemories(ids);
      for (const id of ids) drafts.current.delete(id);
      if (rows.some((m) => m.text.trim())) setForgot({ rows, line: forgotLine(rows, gone, from), undo: gone === rows.length });
    } catch (err) {
      setMemories((prev) => [...prev, ...rows.filter((r) => !prev.some((m) => m.id === r.id))]);
      setForgetError(stripIpcPrefix(err));
    }
    await reloadMemories();
  };
  const undoForget = async (f: Forgot): Promise<void> => {
    // Only this forget's line: one that was still running may have replaced it meanwhile.
    const settle = (next: Forgot | undefined): void => setForgot((cur) => (cur?.rows === f.rows ? next : cur));
    settle({ ...f, busy: true, error: undefined });
    try {
      await window.bean.appendMemories(f.rows);
      settle(undefined);
    } catch (err) {
      const msg = stripIpcPrefix(err);
      settle({ ...f, busy: false, error: /UNIQUE/i.test(msg) ? "a memory with this id already exists" : msg });
    }
    await reloadMemories();
  };
  // Typing goes to a draft, not the row: changing the row's category regroups it, which would
  // remount the focused input mid-word. The row moves only on commit (blur/Enter).
  const commitCategory = (m: Memory): void => {
    if (catDraft?.id !== m.id) return;
    const category = catDraft.value.trim();
    setCatDraft(undefined);
    if (category === (m.category ?? "")) return;
    setMemories((prev) => prev.map((x) => (x.id === m.id ? { ...x, category } : x)));
    // Main sanitizes; refresh so the row lands under the stored (normalized) heading.
    void run(async () => { await window.bean.updateMemoryCategory(m.id, category || null); await refresh(); });
  };
  const renameCategory = (from: string, to: string): void => {
    if (to.trim() === from) return;
    void run(async () => { await window.bean.renameMemoryCategory(from, to); await refresh(); });
  };
  const addMemory = (projectPath?: string): void => {
    const entry: Memory = { id: crypto.randomUUID(), text: "", projectPath, createdAt: new Date().toISOString() };
    addedIds.current.add(entry.id);
    pendingAdds.current.add(entry.id);
    setMemories((prev) => [...prev, entry]);
    setQuery(""); // the new row is empty — a live filter would hide it
    // Kept until a read returns it; a failed append lets the next refresh drop it (the error says why).
    window.bean.appendMemories([entry]).then(() => setMemError(undefined), (err: unknown) => {
      pendingAdds.current.delete(entry.id);
      setMemError(err instanceof Error ? err.message : String(err));
    });
  };
  const undoBatch = (): void => {
    void run(async () => { await window.bean.undoMemoryBatch(); await refresh(); });
  };

  const undoDream = (): void => {
    void run(async () => {
      const { skipped } = await window.bean.undoLastDream();
      setDreamDetails(undefined);
      setDreamNote(skipped > 0 ? `${skipped} ${skipped === 1 ? "entry" : "entries"} changed since — kept your edit` : undefined);
      await refresh();
    });
  };
  const toggleDreamDetails = (): void => {
    if (dreamDetails) { setDreamDetails(undefined); return; }
    void run(async () => setDreamDetails(await window.bean.dreamDetails()));
  };
  const dreamSummary = dream
    ? [dream.merged ? `merged ${dream.merged}` : "", dream.rewritten ? `rewrote ${dream.rewritten}` : "", dream.removed ? `removed ${dream.removed}` : ""]
      .filter(Boolean).join(", ")
    : "";

  const needle = query.trim().toLowerCase();
  // Newest first; rows added in this session stay last, next to the "+ Add" button that made them.
  // Pinned by id, not by empty text: typing the first character mustn't move the focused row.
  const pinned = (m: Memory): number => Number(addedIds.current.has(m.id));
  const newestFirst = (a: Memory, b: Memory): number => pinned(a) - pinned(b) || b.createdAt.localeCompare(a.createdAt);
  // The context label (#858) is searchable too: a fragment's subject often lives only there.
  const matches = (m: Memory): boolean => `${m.text}\n${m.context ?? ""}`.toLowerCase().includes(needle);
  const shown = (needle ? memories.filter(matches) : [...memories]).sort(newestFirst);
  const batchIds = new Set(batch?.ids ?? []);
  const justRemembered = shown.filter((m) => batchIds.has(m.id));
  const sections = memorySections(shown.filter((m) => !batchIds.has(m.id)), ownerIds);
  const categories = [...new Set(memories.flatMap((m) => (m.category ? [m.category] : [])))].sort();
  const youRows = memories.filter((m) => m.category === OWNER_CATEGORY);
  const alwaysOn = new Set(youRows.slice(-OWNER_PIN_LIMIT).map((m) => m.id)); // loadMemories is oldest-first
  // Headings only once the whole owner list (not the filtered view) is big enough to need them.
  const flat = memorySections(memories, ownerIds).ownerCount < FLAT_BELOW;
  const row = (m: Memory, withCategory = false) => (
    <div key={m.id} data-memory-id={m.id} class={`bean-memory-item${m.category === OWNER_CATEGORY && !alwaysOn.has(m.id) ? " bean-memory-item--dim" : ""}`}>
      <input
        class="bean-input bean-memory-input"
        value={m.text}
        onInput={(e) => editMemory(m.id, (e.target as HTMLInputElement).value)}
        onBlur={() => commitMemory(m)}
      />
      {withCategory ? (
        <input
          class="bean-input bean-memory-cat"
          list="bean-memory-categories"
          placeholder="Category"
          aria-label="Category"
          value={catDraft?.id === m.id ? catDraft.value : (m.category ?? "")}
          onInput={(e) => setCatDraft({ id: m.id, value: (e.target as HTMLInputElement).value })}
          onBlur={() => commitCategory(m)}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      ) : null}
      {m.subjectId ? (
        <span class="bean-memory-private" title={ownerIds.includes(m.subjectId) ? "Private to you" : "Private to one chat member"} aria-label="Private">🔒</span>
      ) : null}
      <span class="bean-memory-date" title={new Date(m.createdAt).toLocaleString()}>
        {new Date(m.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
      </span>
      <button type="button" class="bean-memory-del" onClick={() => void forget([m])} aria-label="Delete">×</button>
      {m.context ? <div class="bean-memory-context" title={m.context}>re: {m.context}</div> : null}
    </div>
  );
  const ownerRow = (m: Memory) => row(m, true);
  const heading = (category: string) => {
    if (category === OWNER_CATEGORY) {
      return (
        <div class="bean-memory-group-label">
          You · {Math.min(youRows.length, OWNER_PIN_LIMIT)} of {OWNER_PIN_LIMIT} always on
        </div>
      );
    }
    if (category === "") return <div class="bean-memory-group-label">Uncategorized</div>;
    return (
      <input
        key={category}
        class="bean-memory-group-label bean-memory-cat-name"
        aria-label={`Rename category ${category}`}
        defaultValue={category}
        onBlur={(e) => renameCategory(category, (e.target as HTMLInputElement).value)}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      />
    );
  };
  const ownerGroups = sections.owner;
  const hasYou = ownerGroups.some((g) => g.category === OWNER_CATEGORY);

  const views = (
    <div class="bean-rb-seg bean-rb-seg--small bean-persona-views" role="group" aria-label="Persona views">
      {([["Persona", false], ["Recent", true]] as const).map(([label, on]) => (
        <button key={label} type="button" class={`bean-rb-seg-btn${recent === on ? " bean-rb-seg-btn--on" : ""}`} aria-pressed={recent === on} onClick={() => setRecent(on)}>{label}</button>
      ))}
    </div>
  );
  const forgetNotice = (
    <>
      {forgetError ? <div class="bean-persona-error" role="alert">Couldn't forget: {forgetError}</div> : null}
      {forgot ? (
        <div class="bean-memory-just bean-memory-forgot">
          <div class="bean-memory-just-head">
            <span class="bean-memory-forgot-line" role="status" title={forgot.line}>{forgot.line}</span>
            {forgot.undo ? <button type="button" class="bean-btn bean-btn--ghost" disabled={!canWriteMem} onClick={() => void undoForget(forgot)}>Undo</button> : null}
          </div>
          {forgot.error ? <div class="bean-persona-error" role="alert">Couldn't undo: {forgot.error}</div> : null}
        </div>
      ) : null}
    </>
  );
  if (recent) {
    return (
      <div class="bean-persona">
        {views}
        {away ? <div class="bean-memory-empty" role="status">{away}</div> : null}
        {forgetNotice}
        {memRead.state === "unsupported" ? <div class="bean-memory-empty">{memRead.message}</div>
          : memRead.state === "error" ? <ReadFailed message={`Couldn't read memories: ${memRead.message}`} retry={memRead.retry} />
          : !memView ? <div class="bean-memory-empty">Loading memories…</div>
          : !memView.owners ? <ReadFailed message="Couldn't read which memories are yours." retry={() => void memRead.reload()} />
          : <RecentView memories={memories} ownerIds={memView.owners} canForget={canWriteMem} forget={(m) => void forget([m])} />}
      </div>
    );
  }

  if (!persona) {
    if (personaRead.state === "error") return <div class="bean-persona">{views}<ReadFailed message={personaRead.message} retry={personaRead.retry} /></div>;
    return (
      <div class="bean-panel-empty">{personaRead.state === "unsupported" ? personaRead.message : away ?? "Loading persona…"}</div>
    );
  }

  return (
    <div class="bean-persona">
      {views}
      <div class="bean-persona-label">NAME</div>
      {mode === "view" ? (
        <div class="bean-persona-name">{persona.name}</div>
      ) : (
        <input
          class="bean-input bean-persona-name-input"
          value={draftName}
          onInput={(e) => setDraftName((e.target as HTMLInputElement).value)}
        />
      )}

      <div class="bean-persona-label">TONE</div>
      <div class="bean-persona-tags">
        {mode === "view"
          ? persona.tags.map((tag) => <span key={tag} class="bean-chip">{tag}</span>)
          : PERSONA_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                class={`bean-tag-chip${draftTags.includes(tag) ? " bean-tag-chip--selected" : ""}`}
                onClick={() => toggleTag(tag)}
              >
                {tag}
              </button>
            ))}
      </div>

      {mode === "view" ? (
        <>
          <div class="bean-persona-label">SAMPLE VOICE</div>
          <div class="bean-persona-sample">{SAMPLE_VOICE}</div>
        </>
      ) : null}

      {saveError ? <div class="bean-persona-error">Save failed: {saveError}</div> : null}
      {away ? <div class="bean-memory-empty" role="status">{away}</div> : null}

      {readOnly ? (
        <div class="bean-memory-empty">The persona and memories can be edited only on the core's machine.</div>
      ) : editSupport === "unknown" && mode === "view" ? null : (
        <div class="bean-card-actions">
          {mode === "view" ? (
            <button type="button" class="bean-btn" disabled={!canEdit} onClick={startEdit}>Edit</button>
          ) : (
            <>
              <button type="button" class="bean-btn" disabled={!canEdit} onClick={() => void save()}>Save</button>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={cancelEdit}>Cancel</button>
            </>
          )}
        </div>
      )}

      {memSupport !== "yes" ? null // "unknown" is a cold start: no memory controls until the core says
        : memRead.state === "error" && !memView ? <ReadFailed message={memRead.message} retry={memRead.retry} />
        : !memView ? <div class="bean-memory-empty">Loading memories…</div>
        : (
        <fieldset class="bean-memory-fieldset" disabled={!canWriteMem}>
        <div class="bean-persona-label">MEMORY</div>
        {memError ? <div class="bean-persona-error">Save failed: {memError}</div> : null}
        <input
          type="search"
          class="bean-input bean-input--boxed bean-memory-search"
          placeholder="Search memories"
          aria-label="Search memories"
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />

        {forgetNotice}

        {batch && justRemembered.length > 0 ? (
          <div class="bean-memory-just" ref={justRef}>
            <div class="bean-memory-just-head">
              <span class="bean-memory-group-label">Just remembered · {ago(batch.at)}</span>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={undoBatch}>Undo</button>
            </div>
            {justRemembered.map(ownerRow)}
          </div>
        ) : null}

        {dream && !dream.undone ? (
          <div class="bean-memory-just">
            <div class="bean-memory-just-head">
              <span class="bean-memory-group-label">
                Last dream · {new Date(dream.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })} · {dreamSummary}
              </span>
              <span>
                <button type="button" class="bean-btn bean-btn--ghost" onClick={undoDream}>Undo</button>
                <button type="button" class="bean-btn bean-btn--ghost" aria-expanded={dreamDetails !== undefined} onClick={toggleDreamDetails}>
                  Details {dreamDetails ? "▾" : "▸"}
                </button>
              </span>
            </div>
            {dreamDetails?.map((g, i) => (
              <div key={i} class="bean-memory-dream-row">
                {g.before.join(" · ")} → {g.after ?? <em>removed</em>}
              </div>
            ))}
          </div>
        ) : null}
        {dreamNote ? <div class="bean-memory-empty">{dreamNote}</div> : null}

        <datalist id="bean-memory-categories">
          {[OWNER_CATEGORY, ...categories.filter((c) => c !== OWNER_CATEGORY)].map((c) => <option key={c} value={c} />)}
        </datalist>
        {flat ? (
          <>
            <div class="bean-memory-group-label">About you</div>
            {ownerGroups.length === 0 ? (
              <div class="bean-memory-empty">{needle ? "No matches." : "Nothing yet."}</div>
            ) : (
              ownerGroups.flatMap((g) => g.rows).sort(newestFirst).map(ownerRow)
            )}
          </>
        ) : (
          <>
            {hasYou ? null : (
              <>
                {heading(OWNER_CATEGORY)}
                <div class="bean-memory-empty">
                  {needle ? "No matches." : `Facts here go into every chat — move the ones ${persona?.name.trim() || "Bean"} should always know here`}
                </div>
              </>
            )}
            {ownerGroups.map((g) => (
              <div key={g.category || "-"} class="bean-memory-section">
                {heading(g.category)}
                {g.rows.map(ownerRow)}
              </div>
            ))}
          </>
        )}
        <button type="button" class="bean-btn bean-btn--ghost" onClick={() => addMemory(undefined)}>+ Add about you</button>

        {sections.channels.length > 0 ? <div class="bean-memory-group-label">Channels</div> : null}
        {sections.channels.map((ch) => {
          const all = memories.filter((m) => m.sourceId === ch.sourceId); // also the ones a search or "Just remembered" keeps out of this group
          return (
          <details key={ch.sourceId} class="bean-memory-channel">
            <summary>{ch.title} · {ch.rows.length}</summary>
            {ch.rows.map((m) => row(m))}
            <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void forget(all, ch.title)}>
              Forget all {all.length} from here
            </button>
          </details>
          );
        })}

        {sections.others.length > 0 ? (
          <>
            <div class="bean-memory-group-label">Others</div>
            {sections.others.map((m) => row(m))}
          </>
        ) : null}

        {projectsByName(projects).filter((p) => sections.projects.some((m) => m.projectPath === p.path)).map((p) => (
          <div key={p.path}>
            <div class="bean-memory-group-label">{p.name}</div>
            {sections.projects.filter((m) => m.projectPath === p.path).map((m) => row(m))}
          </div>
        ))}
        </fieldset>
      )}
    </div>
  );
}
