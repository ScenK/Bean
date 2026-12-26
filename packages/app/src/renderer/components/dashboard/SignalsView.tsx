import { useEffect, useRef, useState } from "preact/hooks";
import type { GroupHold, HandoffEvent, OwnerSignalMutation, Routine, SignalEntry, SignalRejection } from "@bean/core";
import { deriveConnections, signalValue } from "@bean/core/standing";
import { SIGNAL_TOKEN_RE } from "@bean/core/coordination-types";
import type { RoutineStateView } from "@bean/host";
import type { DashboardRunTarget } from "../../../channels.js";
import { readBoard } from "../../shared/board.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { useCoreRead } from "../../shared/core-read.js";
import { ReadFailed } from "../../shared/ReadFailed.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { OLD_CORE_NOTICE } from "../routines/Coordination.js";
import { signalSourceText, valuesOf } from "../routines/coordination-text.js";
import { holdText, membersOf, resumeChange, resumeNote } from "../routines/group-text.js";
import { wallClock, whenLabel, type ScheduleZone } from "../routines/core-zone.js";
import { agoText } from "../routines/watch-status.js";
import {
  allowTarget, blockedCauses, connectionLines, handoffStatusText, heldSlotText, impactText, isQuietHandoff, isUnreadable, ownerChange, PIN_FOR, rejectionText, runOf,
  shadowValue, sortSignals, type SignalEditKind,
} from "./signals.js";

// The Dashboard's Signals pane (#1670): what's on hold, the signals and the owner's hand on them, how
// the sprouts are wired, and what started what. Wording and edits are signals.ts.

const EVENTS_PAGE = 20;

/** The row being changed. `seen` is the entry the owner looked at: polls don't move it. */
interface Edit { kind: SignalEditKind; key: string; seen: SignalEntry | undefined; value: string; pinDays: string; conflict?: { now: SignalEntry | undefined }; error?: string }

const SUBMIT: Record<SignalEditKind, string> = { edit: "Save", pin: "Pin", clear: "Clear" };
const ANYWAY: Record<SignalEditKind, string> = { edit: "Set anyway", pin: "Pin anyway", clear: "Clear anyway" };

const openSprout = (routine: string): void => void window.bean.openComponent("routines", { routine });

export function SignalsView(props: {
  routines: Routine[]; states: Record<string, RoutineStateView>; zone: ScheduleZone; away: string | undefined;
  /** A deep link's key: shown, or offered to set when there's no such signal. */
  focus: { signal: string } | undefined; onFocused: () => void;
  refresh: () => Promise<void>; openRun: (target: DashboardRunTarget) => void;
}) {
  const { routines, states, zone, away, focus, onFocused, refresh, openRun } = props;
  const caps = useCapabilities();
  const board = caps.support("boardList");
  // An older core has no group pauses to ask for.
  const groupsOn = caps.support("groupHold") === "yes";
  const [eventPages, setEventPages] = useState(1);
  const read = useCoreRead("boardList", async () => {
    const [signals, rejections, events, groups] = await Promise.all([
      readBoard("signals"), readBoard("rejections"), readBoard("events", eventPages, EVENTS_PAGE),
      groupsOn ? readBoard("groups") : undefined,
    ]);
    return { signals: signals.items as SignalEntry[], rejections: rejections.items as SignalRejection[], events: events.items as HandoffEvent[], moreEvents: events.more, groups: (groups?.items ?? []) as GroupHold[], at: new Date() };
  });
  // The last answer stays through a failed read, dated.
  const last = useRef(read.state === "ready" ? read.value : undefined);
  if (read.state === "ready") last.current = read.value;
  const data = last.current;
  useEffect(() => { if (groupsOn && data) void read.reload(); }, [groupsOn]);
  const [edit, setEdit] = useState<Edit | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [lit, setLit] = useState<{ key: string } | undefined>(undefined);
  const [filter, setFilter] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const focusRow = useRef<string | undefined>(undefined);

  const now = new Date();
  const canWrite = board === "yes" && !away && read.state !== "unsupported";
  const locked = !canWrite || busy;

  const poll = useRef(() => {});
  // A failed read waits for its Retry (or the reattach): polling it would flash the error every 5 s.
  poll.current = () => { if (!away && read.state === "ready" && !read.refreshing) void read.reload(); };
  useEffect(() => {
    const t = setInterval(() => poll.current(), 5000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { if (eventPages > 1) void read.reload(); }, [eventPages]);

  const rowEl = (key: string): HTMLElement | null | undefined => root.current?.querySelector<HTMLElement>(`[data-signal="${key}"]`);
  const start = (kind: SignalEditKind, key: string, seen: SignalEntry | undefined): void => {
    setSaid("");
    setEdit({ kind, key, seen, value: seen?.value ?? "", pinDays: PIN_FOR[0]![0] });
  };
  const close = (): void => { focusRow.current = edit?.key; setEdit(undefined); };
  // The cursor goes into an opened (or refused) edit, and back to its row once that closes.
  useEffect(() => {
    if (edit) { root.current?.querySelector<HTMLElement>("[data-edit-focus]")?.focus(); return; }
    if (focusRow.current === undefined) return;
    (rowEl(focusRow.current) ?? root.current)?.focus();
    focusRow.current = undefined;
  }, [edit?.key, edit?.kind, edit?.conflict]);

  useEffect(() => {
    if (!focus || !data) return;
    const { signal } = focus;
    if (!data.signals.some((s) => s.key === signal) && edit?.key !== signal) {
      if (board === "unknown") return;
      if (edit) setSaid(`Finish changing ${edit.key} first, then set ${signal}.`);
      else if (canWrite) start("edit", signal, undefined);
    }
    setLit({ key: signal });
    onFocused();
  }, [focus, data, board]);
  useEffect(() => {
    if (lit === undefined) return;
    const el = rowEl(lit.key);
    el?.scrollIntoView?.({ block: "center" });
    if (!edit) el?.focus();
  }, [lit]);

  /** Runs one owner action and says how it went; what's shown is read again either way. */
  const act = async (run: () => Promise<string>, rowKey?: string): Promise<void> => {
    setBusy(true);
    setSaid("");
    let text: string;
    try { text = await run(); } catch (e) { text = stripIpcPrefix(e); }
    await Promise.all([read.reload(), refresh()]);
    setSaid(text);
    setBusy(false);
    // The button may be gone with what it did.
    if (!root.current?.contains(document.activeElement)) ((rowKey !== undefined ? rowEl(rowKey) : undefined) ?? root.current)?.focus({ preventScroll: true });
  };
  const change = (m: OwnerSignalMutation, done: string, rowKey?: string): Promise<void> =>
    act(async () => ("conflict" in await window.bean.boardSet(m) ? "It changed since you looked — check it and try again." : done), rowKey);

  const submit = async (e: Edit, seen: SignalEntry | undefined): Promise<void> => {
    setBusy(true);
    setSaid("");
    try {
      const r = await window.bean.boardSet(ownerChange(e.kind, e.key, e.value.trim(), e.pinDays, seen, new Date()));
      await Promise.all([read.reload(), refresh()]);
      if ("conflict" in r) { setEdit({ ...e, conflict: { now: r.current }, error: undefined }); return; }
      setSaid(e.kind === "clear" ? `${e.key} cleared` : `${e.key} is now ${e.value.trim()}${e.kind === "pin" ? ", pinned" : ""}`);
      close();
    } catch (err) {
      setEdit({ ...e, error: stripIpcPrefix(err) });
    } finally {
      setBusy(false);
    }
  };

  const runLink = (routine: string, runId: string | undefined, label?: string) => {
    const run = runOf(states, routine, runId);
    return run ? <> · <button type="button" class="bean-dash-link" aria-label={label ? undefined : `Open the run of ${routine}`} onClick={() => openRun({ routine, startedAt: run.startedAt })}>{label ?? "Run"}</button></> : null;
  };
  const sproutLink = (name: string) => routines.some((r) => r.name === name)
    ? <button type="button" class="bean-dash-link" onClick={() => openSprout(name)}>{name}</button>
    : <span>{name} (gone)</span>;
  const button = (label: string, onClick: () => void, more: { disabled?: boolean; name?: string } = {}) => (
    <button type="button" class="bean-routines-todo-link" disabled={locked || more.disabled} aria-label={more.name} onClick={onClick}>{label}</button>
  );

  const editForm = (e: Edit) => {
    const seen = e.conflict ? e.conflict.now : e.seen;
    const typed = e.value.trim();
    const valid = e.kind === "clear" || SIGNAL_TOKEN_RE.test(typed);
    const next = ownerChange(e.kind, e.key, typed, e.pinDays, seen, now);
    const setters = routines.filter((r) => r.enabled && deriveConnections([r]).signals.some((s) => s.key === e.key && s.writers.length > 0)).map((r) => r.name);
    const nowValue = signalValue(seen, now);
    return (
      <form class="bean-dash-signal-edit" onSubmit={(ev) => { ev.preventDefault(); if (!locked && valid) void submit(e, seen); }}
        onKeyDown={(ev) => { if (ev.key === "Escape" && !busy) { ev.stopPropagation(); close(); } }}>
        {e.conflict ? (
          <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="alert">
            It changed while you were editing: {nowValue === undefined ? "it has no value now" : `it's ${nowValue} now`}, {signalSourceText(seen, now, zone)}.
          </div>
        ) : null}
        <div class="bean-routines-coord-row">
          {e.kind === "clear" ? <span>Clear {e.key}?</span> : (
            <>
              <label class="bean-routines-coord-row">{e.key} =
                <input class="bean-input bean-input--boxed" type="text" spellcheck={false} list="bean-dash-signal-values" data-edit-focus aria-label={`Value of ${e.key}`} value={e.value}
                  onInput={(ev) => setEdit({ ...e, value: (ev.target as HTMLInputElement).value })} />
              </label>
              <datalist id="bean-dash-signal-values">{valuesOf(e.key, routines).map((v) => <option key={v} value={v} />)}</datalist>
            </>
          )}
          {e.kind === "pin" ? (
            <label class="bean-routines-coord-row">for
              <select class="bean-routines-chip-select" aria-label="Pin for" value={e.pinDays} onChange={(ev) => setEdit({ ...e, pinDays: (ev.target as HTMLSelectElement).value })}>
                {PIN_FOR.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </label>
          ) : null}
          <button type="submit" class="bean-routines-todo-link" disabled={locked || !valid} {...(e.kind === "clear" ? { "data-edit-focus": true } : {})}>{(e.conflict ? ANYWAY : SUBMIT)[e.kind]}</button>
          <button type="button" class="bean-routines-todo-link" disabled={busy} onClick={close}>{e.conflict ? "Keep current" : "Cancel"}</button>
        </div>
        {!valid && typed ? <div class="bean-routines-coord-note bean-routines-coord-note--bad">Letters, digits, ".", "_" or "-", up to 40.</div> : null}
        {valid ? <div class="bean-routines-coord-note">{impactText(e.key, e.kind === "clear" ? null : typed, routines, data?.signals ?? [], now)}</div> : null}
        {next.action === "set" ? (
          <div class="bean-routines-coord-note">{next.expiresAt ? `Expires ${whenLabel(new Date(next.expiresAt), now, zone.timeZone)}, as before` : "Lasts until cleared"}</div>
        ) : null}
        {e.kind === "edit" && !seen?.pinned && setters.length > 0 ? (
          <div class="bean-routines-coord-note">{setters.join(", ")} can set it too, so the next report replaces yours. Pin it to keep your value.</div>
        ) : null}
        {e.error ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="alert">{e.error}</div> : null}
      </form>
    );
  };

  const connections = deriveConnections(routines);
  const signalRow = (key: string, s: SignalEntry | undefined) => {
    const value = signalValue(s, now);
    const shadow = s?.pinned ? shadowValue(s, now) : undefined;
    const readers = new Set(connections.signals.find((c) => c.key === key)?.readers.map((r) => r.routine)).size;
    const editing = edit?.key === key;
    return (
      <div key={key} class={`bean-dash-signal${lit?.key === key ? " bean-dash-signal--lit" : ""}`} data-signal={key} tabIndex={-1} role="group" aria-label={`Signal ${key}`}>
        <div class="bean-dash-remembered-text"><b>{key}</b>{s ? ` = ${s.value}` : ""}{s && value === undefined ? ` · ${s.clearedAt ? "cleared" : "expired"}` : ""}</div>
        <div class="bean-routines-coord-note">
          {signalSourceText(s, now, zone)}{s ? runLink(s.setBy, s.runId) : null} · {readers === 0 ? "no sprout reads it" : `affects ${readers} sprout${readers === 1 ? "" : "s"}`}
        </div>
        {s?.note ? <div class="bean-routines-coord-note">{s.note}</div> : null}
        {s?.pinned && s.shadow && shadow !== s.value ? (
          <div class="bean-routines-coord-note">
            Pinned {s.value} · {s.shadow.by} {s.shadow.cleared ? "cleared it" : `${shadow === undefined ? "said" : "says"} ${s.shadow.value}`}, {agoText(s.shadow.at, now)}
          </div>
        ) : null}
        {editing ? editForm(edit!) : canWrite || away ? (
          <div class="bean-routines-coord-row">
            {button("Edit", () => start("edit", key, s), { disabled: edit !== undefined, name: `Edit ${key}` })}
            {s?.pinned
              ? button(shadow === undefined ? "Unpin & clear" : shadow === s.value ? "Unpin" : `Unpin & use ${shadow}`,
                () => void change({ action: "unpin", key, version: s.version, ...(s.shadow ? { shadowAt: s.shadow.at } : {}) }, `${key} unpinned`, key), { disabled: edit !== undefined })
              : button("Pin", () => start("pin", key, s), { disabled: edit !== undefined, name: `Pin ${key}` })}
            {value !== undefined ? button("Clear", () => start("clear", key, s), { disabled: edit !== undefined, name: `Clear ${key}` }) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const causes = blockedCauses(routines, states);
  const asOf = data && (away || read.state === "error") ? `as of ${wallClock(data.at).hhmm}` : undefined;
  const runAnyway = (r: Routine): Promise<void> => act(async () => {
    const a = await window.bean.routinesRunNow(r.name, true);
    return a.started ? `${r.name} started` : a.reason || "couldn't start the run";
  });
  const resume = (h: GroupHold, members: Routine[]): Promise<void> => act(async () =>
    ("conflict" in await window.bean.groupHold(resumeChange(h)) ? "It changed since you looked — check it and try again."
      : members.length > 0 ? `${h.group} resumed — its sprouts run at their next time` : `${h.group}'s pause cleared`));
  const drop = (r: Routine, slotAt: string): Promise<void> => act(async () =>
    (await window.bean.routinesDropHeld(r.name, slotAt) ? `Dropped — ${r.name} runs at its next time` : "That run isn't waiting any more"));

  // The edited row reads as it did when the edit opened, and stays even if the signal goes.
  const shown = data ? sortSignals(data.signals, now).map((s) => ({ key: s.key, entry: edit?.key === s.key ? edit.seen : s })) : [];
  if (edit && !shown.some((s) => s.key === edit.key)) shown.unshift({ key: edit.key, entry: edit.seen });
  const lines = connectionLines(routines, filter);

  return (
    <div class="bean-dash-signals" ref={root} tabIndex={-1}>
      <div class="bean-dash-header">
        <span class="bean-dash-orb" />
        <div class="bean-dash-header-main">
          <h2 class="bean-dash-title">Signals</h2>
          <div class="bean-dash-header-sub">What sprouts tell each other, and what waits on it{asOf ? ` · ${asOf}` : ""}</div>
        </div>
      </div>
      <div class="bean-routines-coord-note" role="status" data-signals-said>{said}</div>
      {board === "no" || read.state === "unsupported" ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">{OLD_CORE_NOTICE}</div> : (
        <>
          {read.state === "error" ? <ReadFailed message={`Couldn't read the signals: ${read.message}`} retry={read.retry} /> : null}

          <section class="bean-dash-signals-section" aria-label="Blocked now">
            <div class="bean-field-label">BLOCKED NOW</div>
            {causes.length === 0 ? <div class="bean-routines-coord-note">Nothing is on hold.</div> : causes.map((c) => (
              <details key={c.cause} class="bean-dash-signals-fold" open>
                <summary>{c.cause} · holds {c.held.length}{c.failing.length > 0 ? <span class="bean-routines-coord-note--bad"> · source failing ({c.failing.join(", ")})</span> : null}</summary>
                {c.held.map(({ routine: r, heldSlotAt, also }) => {
                  const slot = heldSlotAt ? heldSlotText(r.cron, heldSlotAt, now, zone) : undefined;
                  return (
                    <div key={r.name} class="bean-routines-coord-row">
                      {sproutLink(r.name)}
                      {also ? <span class="bean-routines-hold-source">also {also}</span> : null}
                      {slot ? (
                        <>
                          <span class="bean-routines-hold-source">{slot.text}</span>
                          {canWrite || away ? (
                            <>
                              {button(r.todoDriven ? "Run 1 task anyway" : "Run anyway", () => void runAnyway(r), { disabled: states[r.name]?.running === true })}
                              {button(slot.drop, () => void drop(r, heldSlotAt!))}
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  );
                })}
              </details>
            ))}
          </section>

          {data && data.groups.length > 0 ? (
            <section class="bean-dash-signals-section" aria-label="Paused groups">
              <div class="bean-field-label">PAUSED GROUPS</div>
              {data.groups.map((h) => {
                const members = membersOf(h.group, routines);
                const note = resumeNote(members, states);
                return (
                  <div key={h.group} class="bean-routines-coord-row" data-group-hold={h.group}>
                    <b>{h.group}</b>
                    <span class="bean-routines-hold-source">
                      {holdText(h, now, zone)} · {members.length === 0 ? "no sprout is in it" : `${members.length} sprout${members.length === 1 ? "" : "s"}`}{h.reason ? ` · ${h.reason}` : ""}{note ? ` · on resume, ${note}` : ""}
                    </span>
                    {canWrite || away ? (members.length === 0
                      ? button("Clear", () => void resume(h, members), { name: `Clear the pause of ${h.group}` })
                      : button("Resume", () => void resume(h, members), { name: `Resume group ${h.group}` })) : null}
                  </div>
                );
              })}
            </section>
          ) : null}

          {data ? (
            <section class="bean-dash-signals-section" aria-label="Signals">
              <div class="bean-field-label">SIGNALS</div>
              {shown.length === 0 ? <div class="bean-routines-coord-note">No signal is set.</div> : shown.map((s) => signalRow(s.key, s.entry))}
              {data.rejections.length > 0 ? (
                <details class="bean-dash-signals-fold" data-signal-rejections>
                  <summary>{data.rejections.length} refused write{data.rejections.length === 1 ? "" : "s"}</summary>
                  {data.rejections.map((r) => (
                    <div key={r.id} class="bean-routines-coord-row">
                      <span><i>{r.routine}</i> {rejectionText(r)} <span class="bean-routines-hold-source">· {r.count} time{r.count === 1 ? "" : "s"}, last {agoText(r.lastAt, now)}</span></span>
                      {canWrite || away ? (
                        <>
                          {isUnreadable(r) ? null : button("Allow…", () => void window.bean.openComponent("routines", allowTarget(r)))}
                          {button("Dismiss", () => void change({ action: "dismissRejection", id: r.id }, "Dismissed"))}
                        </>
                      ) : null}
                    </div>
                  ))}
                </details>
              ) : null}
            </section>
          ) : read.state === "error" ? null : <div class="bean-routines-coord-note">Loading…</div>}
        </>
      )}

      <section class="bean-dash-signals-section" aria-label="Connections">
        <div class="bean-field-label">CONNECTIONS</div>
        {lines.length > 0 || filter ? (
          <input class="bean-input bean-input--boxed" type="search" placeholder="Filter" aria-label="Filter connections" value={filter} onInput={(e) => setFilter((e.target as HTMLInputElement).value)} />
        ) : null}
        {lines.length === 0 ? <div class="bean-routines-coord-note">{filter ? "Nothing matches." : "No sprout is connected to another."}</div> : lines.map((l, i) => (
          <div key={i} class="bean-routines-coord-row" data-connection>
            {l.from ? sproutLink(l.from) : <span class="bean-routines-hold-source">nothing sets it</span>} → {l.via} → {l.to ? sproutLink(l.to) : <span class="bean-routines-hold-source">no sprout reads it</span>}
          </div>
        ))}
      </section>

      {data && board !== "no" ? (
        <section class="bean-dash-signals-section" aria-label="Recent handoffs">
          <div class="bean-field-label">RECENT HANDOFFS</div>
          {data.events.length === 0 ? <div class="bean-routines-coord-note">No sprout has handed off to another yet.</div> : data.events.map((e) => (
            <div key={e.id} class={`bean-routines-coord-row${isQuietHandoff(e) ? " bean-dash-handoff--quiet" : ""}`} data-handoff={e.status}>
              {sproutLink(e.source)} → {sproutLink(e.target)}
              <span class={e.status === "refused" || e.status === "failed" ? "bean-routines-coord-note--bad" : ""}>{handoffStatusText(e)}</span>
              {e.action === "queue" ? <span>“{e.task}”</span> : null}
              <span class="bean-routines-hold-source">{e.reason ? `${e.reason} · ` : ""}{agoText(e.createdAt, now)}{runLink(e.source, e.runId, `${e.source}'s run`)}</span>
            </div>
          ))}
          {data.moreEvents ? <button type="button" class="bean-routines-todo-link" disabled={read.refreshing || Boolean(away)} onClick={() => setEventPages((n) => n + 1)}>Show more</button> : null}
        </section>
      ) : null}
    </div>
  );
}
