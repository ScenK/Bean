import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { WorkAction, WorkActResult, WorkFile, WorkQuestion, WorkRow } from "@bean/core";
import type { DashboardRunTarget } from "../../../channels.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { ChipMenu } from "../../shared/ChipMenu.js";
import { localLinkOf, Markdown } from "../../shared/Markdown.js";
import { spineAt } from "../../shared/marks.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import { scheduleZone } from "../routines/core-zone.js";
import { AnswerForm, unsentDraft } from "./AnswerForm.js";
import { deadlineText } from "./answers.js";
import { CombineBox } from "./CombineBox.js";
import { ACTION_LABELS, closedBy, movingView, openSignal, shortRef, stateWord, ticketUrl, titleOf, waitingView } from "./desk.js";
import { StopConfirm } from "./StopConfirm.js";
import type { Desk } from "./use-desk.js";
import { useWork } from "./use-work.js";
import { FileView, ListedFile } from "./WorkFiles.js";
import { WorkPath } from "./WorkPath.js";
import { canRetry, filesFor, notesOf, onItsWay, refusedText, runningLeg, sentText } from "./work-page.js";

type FormKind = "sendBack" | "acceptAndTicket";
const FORM: Record<FormKind, { hint: string; send: string; empty: string }> = {
  sendBack: { hint: "What should change?", send: "Send back", empty: "Say what should change first." },
  acceptAndTicket: { hint: "What should the new ticket fix?", send: "Accept and open the ticket", empty: "Say what the ticket is about first." },
};
const TEXT_MAX = 4000; // the host's WORK_TEXT_MAX
/** What was typed and not sent, by work, while the window is open. */
const drafts = new Map<string, string>();

/** One work: its result, what you can decide about it, and how it got here (#1787). */
export function WorkPage({ id, desk, from, back, open, openRun }: {
  id: string; desk: Desk; /** Where Back goes. */ from: string; back: () => void; open: (id: string) => void; openRun: (t: DashboardRunTarget) => void;
}) {
  const { detail: got, error, away, refresh } = useWork(id);
  const detail = got && !("gone" in got) ? got : undefined;
  const w = detail?.work;
  const workId = w?.id ?? id; // another one, once this was combined with it
  const now = new Date();
  const caps = useCapabilities();
  const zone = scheduleZone(caps);
  const routines = desk.data?.routines ?? [];
  const going = detail && runningLeg(detail);
  // `answered` = the entry sent back, answered or retried: the line goes once the work is no longer on its way. `stopping` = the leg: it goes once that ended.
  const [message, setMessage] = useState<{ text: string; undo?: true; newer?: string; answered?: string; stopping?: string } | undefined>(undefined);
  const [form, setForm] = useState<FormKind | undefined>(undefined);
  const [text, setText] = useState(drafts.get(id) ?? "");
  const [title, setTitle] = useState<string | undefined>(undefined);
  const [removing, setRemoving] = useState<WorkFile | undefined>(undefined);
  const [combining, setCombining] = useState(false);
  const [confirm, setConfirm] = useState<{ entryId: string; others: string[] } | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const inline = useRef<HTMLElement | null>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const refocus = useRef(false);
  // What the owner is looking at. An answer names it, so one meant for an older result is refused, not given to a newer one.
  const seen = useRef<string | undefined>(undefined);
  if (w && !w.entryId) seen.current = undefined;
  seen.current ??= w?.entryId;

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { if (form) field.current?.focus(); }, [form]);
  useEffect(() => { inline.current?.querySelector<HTMLElement>("input, button")?.focus(); }, [title === undefined, removing]);
  useEffect(() => { if (w && message?.answered && !onItsWay(w, message.answered)) setMessage(undefined); }, [w, message]);
  useEffect(() => { if (message?.stopping && detail && going?.id !== message.stopping) setMessage(undefined); }, [detail, message]);
  useEffect(() => { confirmBox.current?.querySelector("button")?.focus(); }, [confirm]);
  // The button that was pressed may be gone with the state it belonged to.
  useLayoutEffect(() => {
    if (!refocus.current || busy) return;
    refocus.current = false;
    if (!document.activeElement || document.activeElement === document.body) status.current?.focus();
  });

  const type = (value: string): void => {
    setText(value);
    if (value) drafts.set(id, value); else drafts.delete(id);
  };
  const act = async (action: WorkAction, done: (r: Extract<WorkActResult, { ok: true }>) => { text: string; undo?: true }): Promise<void> => {
    if (acting.current || away) return;
    acting.current = true;
    setBusy(true);
    setMessage(undefined);
    setConfirm(undefined);
    try {
      const r = await window.bean.workAct(workId, action);
      if ("refused" in r && r.others?.length && action.kind === "stop") setConfirm({ entryId: action.entryId, others: r.others.map((o) => o.title) });
      else setMessage("ok" in r ? { ...done(r), ...(action.kind === "sendBack" || action.kind === "answer" || action.kind === "retry" ? { answered: action.entryId } : action.kind === "stop" ? { stopping: action.entryId } : {}) } : { text: refusedText(r.refused), ...(r.work && r.work.id !== workId ? { newer: r.work.id } : {}) });
    } catch (err) {
      setMessage({ text: isConnectionLost(err) ? `${stripIpcPrefix(err)} It may have gone through.` : stripIpcPrefix(err) });
    }
    await Promise.all([refresh(), desk.refresh()]);
    seen.current = undefined; // from here on the owner looks at what is true now
    refocus.current = true;
    acting.current = false;
    setBusy(false);
  };
  const answer = (kind: "accept" | "done" | "retry", said: Parameters<typeof act>[1]): void => { if (seen.current) void act({ kind, entryId: seen.current }, said); };
  const reopen = (): void => { void act({ kind: "reopen" }, () => ({ text: "Reopened." })); };
  const dismiss = (): void => { void act({ kind: "dismiss" }, () => ({ text: "Closed without finishing.", undo: true })); };
  const send = async (): Promise<void> => {
    if (!form || !w?.sendTo || !seen.current) return;
    if (!text.trim()) { setMessage({ text: FORM[form].empty }); field.current?.focus(); return; }
    const to = w.sendTo.name;
    await act({ kind: form, entryId: seen.current, text }, (r) => {
      type("");
      setForm(undefined);
      return { text: form === "sendBack" ? sentText(to, r) : `Accepted. ${to} was asked to open the ticket.` };
    });
  };
  const rename = async (): Promise<void> => {
    if (title?.trim()) await act({ kind: "rename", text: title }, () => { setTitle(undefined); return { text: "Renamed." }; });
  };
  const closeInline = (): void => { setTitle(undefined); setRemoving(undefined); setCombining(false); heading.current?.focus(); };
  const openForm = (kind: FormKind): void => { opener.current = document.activeElement as HTMLElement | null; setForm(kind); };
  const remove = async (file: WorkFile): Promise<void> => {
    setRemoving(undefined);
    await act({ kind: "removeFile", fileId: file.id }, () => ({ text: `Removed ${file.name}.` }));
  };

  const openLink = (e: MouseEvent): void => {
    const href = localLinkOf(e);
    if (!href) return;
    if (caps.has("pathOpen")) { window.bean.reportOpenPath(href); return; }
    setMessage({ text: `That file is on ${caps.host ?? "the core's machine"}. It can't be opened here.` });
    status.current?.focus(); // the link may be far below it
  };

  const off = Boolean(away) || busy;
  const button = (label: string, press: () => void, ghost = true, disabled = off) => (
    <button type="button" class={`bean-btn${ghost ? " bean-btn--ghost" : ""}`} aria-disabled={disabled} onClick={() => { if (!disabled) press(); }}>{label}</button>
  );
  const workLink = (c: { id: string; ref?: string; title: string }) => (
    <button key={c.id} type="button" class="bean-desk-link bean-work-ref" onClick={() => open(c.id)}>{c.ref ? `${shortRef(c.ref)} ` : ""}{c.title}</button>
  );

  const stop = (entryId: string, all?: true): void => { void act({ kind: "stop", entryId, ...(all ? { all } : {}) }, () => ({ text: "Stopping it." })); };
  const stopRun = () => (!going ? null : confirm?.entryId === going.id ? (
    <div ref={confirmBox}><StopConfirm others={confirm.others} off={off} keep={() => { setConfirm(undefined); heading.current?.focus(); }} stop={() => stop(going.id, true)} /></div>
  ) : button(ACTION_LABELS.stop, () => stop(going.id)));

  const targetLine = (r: WorkRow) => {
    const asks = r.leg?.routine;
    const choose = (label: string) => (routines.some((x) => x.name === asks)
      ? <button type="button" class="bean-desk-link" onClick={() => void window.bean.openComponent("routines", { routine: asks!, tab: "recipe" })}>{label}</button> : null);
    if (!r.sendTo) return <p>No sprout takes changes for this work. {choose("Choose one")}</p>;
    return r.sendTo.problem ? <p>Changes go to &quot;{r.sendTo.name}&quot;, which {r.sendTo.problem}. {choose("Choose another")}</p>
      : <p>Accept closes this work. Send back undoes nothing: your comment goes to <b>{r.sendTo.name}</b>, and this returns here once it has been checked again.</p>;
  };

  const formBox = (r: WorkRow, kind: FormKind) => (
    <form class="bean-work-form" onSubmit={(e) => { e.preventDefault(); if (!off) void send(); }} onKeyDown={(e) => { if (e.key === "Escape" && !e.isComposing) { e.stopPropagation(); setForm(undefined); opener.current?.focus(); } }}>
      <textarea ref={field} class="bean-input--boxed" rows={4} maxLength={TEXT_MAX} aria-label={FORM[kind].hint} placeholder={FORM[kind].hint} value={text} onInput={(e) => type(e.currentTarget.value)} />
      <button type="submit" class="bean-btn" aria-disabled={off || r.ask !== "accept"}>{FORM[kind].send}</button>
    </form>
  );

  /** A chat's work (#1792): it goes on in its chat, and closes here or there. */
  const chatPanel = (r: WorkRow, chat: NonNullable<WorkRow["chat"]>, said: ComponentChildren) => (
    <>
      <h2>{stateWord(r, now)}</h2>
      {r.state === "closed" ? null : <p>{(r.state === "waiting" ? waitingView(r, now) : movingView(r, now)).line}</p>}
      {said}
      <div class="bean-work-acts">
        {chat.threadId ? button(ACTION_LABELS.openChat, () => window.bean.openChatSynced("desktop", chat.threadId!), false, Boolean(away)) : null}
        {r.state === "closed" ? (chat.threadId ? button("Reopen", reopen) : null)
          : chat.running ? null : button(ACTION_LABELS.done, () => void act({ kind: "done", ...(seen.current ? { entryId: seen.current } : {}) }, () => ({ text: "Done. It's in the Library.", undo: true })))}
      </div>
    </>
  );

  /** `said` = the summary, when the result itself is something else. */
  const asks = (r: WorkRow, said: ComponentChildren, question: WorkQuestion | undefined) => {
    if (r.chat) return chatPanel(r, r.chat, said);
    const view = r.state === "waiting" ? waitingView(r, now) : undefined;
    const canSend = r.sendTo !== undefined && !r.sendTo.problem;
    if (r.ask === "accept") {
      return (
        <>
          <h2>Does it do what you wanted?</h2>
          {said}
          {r.openChildren.length > 0 ? (
            <p>Still open: {r.openChildren.map((c, i) => <>{i > 0 ? ", " : ""}{workLink(c)}</>)}. {r.openChildren.length === 1 ? "It carries on by itself" : "They carry on by themselves"} if you accept.</p>
          ) : null}
          <div class="bean-work-acts">
            {button("Accept", () => answer("accept", () => ({ text: "Accepted. It's in the Library.", undo: true })), false)}
            {canSend ? button("Accept, and open a ticket", () => openForm("acceptAndTicket")) : null}
            {canSend ? button("Send back", () => openForm("sendBack")) : null}
          </div>
          {form && canSend ? formBox(r, form) : null}
          {targetLine(r)}
        </>
      );
    }
    if (r.ask === "read") return <><h2>A report for you</h2>{said}<div class="bean-work-acts">{button("Done reading", () => answer("done", () => ({ text: "Read. It's in the Library.", undo: true })), false)}</div></>;
    if (r.ask === "decide") {
      return (
        <>
          <h2>{view!.line}</h2>
          {question?.payload.defaultAt ? <p>{deadlineText(question.routine ?? "Bean", question.payload.defaultAt, zone, now)}</p> : null}
          <div class="bean-work-acts">
            {ticketUrl(r) ? <a class={`bean-btn${r.answerable ? " bean-btn--ghost" : ""} bean-desk-ticket`} href={ticketUrl(r)}>Open the ticket</a> : null}
            {button("Close without finishing", dismiss)}
          </div>
        </>
      );
    }
    if (r.ask === "stuck") {
      const retry = canRetry(r);
      return (
        <>
          <h2>{view!.word}</h2>
          <p>{view!.line}</p>
          {view!.more ? <p>{view!.more}</p> : null}
          <div class="bean-work-acts">
            {retry ? button("Retry", () => answer("retry", (x) => ({ text: x.started === "next" ? "It runs next." : x.started === "queued" ? "Queued to run again." : "Started." })), false) : null}
            {stopRun()}
            {button("Close without finishing", dismiss)}
          </div>
          {retry ? <p>The last try may already have done some of this.</p> : null}
        </>
      );
    }
    return r.state === "closed" ? <><h2>{closedBy(r)}</h2>{said}<div class="bean-work-acts">{button("Reopen", reopen)}</div></> : <><h2>In progress</h2><p>{movingView(r, now).line}</p>{going ? <div class="bean-work-acts">{stopRun()}</div> : null}{r.hold?.signal !== undefined ? <div class="bean-work-acts">{button(ACTION_LABELS.signal, () => openSignal(r), true, false)}</div> : null}{said}</>;
  };

  const page = () => {
    if (!detail || !w) return null;
    const { media, reports, listed, earlier } = filesFor(detail);
    const notes = notesOf(detail, routines, now);
    const files = (list: readonly WorkFile[]) => list.map((f) => <FileView key={f.id} workId={w.id} file={f} />);
    const report = (list: readonly WorkFile[]) => list.map((f) => <section key={f.id} class="bean-desk-section"><h2 class="bean-desk-label">{f.name}</h2><FileView workId={w.id} file={f} /></section>);
    const list = (of: readonly WorkFile[]) => (of.length > 0 ? <ul class="bean-work-list">{of.map((f) => <ListedFile key={f.id} workId={w.id} file={f} />)}</ul> : null);
    const questions = detail.entries.filter((e) => e.kind === "question");
    const question = w.ask === "decide" ? questions.find((q) => q.id === w.entryId) : undefined;
    // One that was settled while an answer was being typed stays, locked.
    const forms = questions.filter((q) => (q === question ? w.answerable : unsentDraft(q)));
    const old = filesFor({ files: earlier.map((f) => ({ ...f, entryId: "" })), deliverable: "" });
    return (
      <>
        <div class="bean-work-hero">
          <div class="bean-work-result">
            {forms.map((q) => (
              <AnswerForm key={q.id} question={q} off={off} say={(said) => setMessage({ text: said })}
                send={(answers, sent) => act({ kind: "answer", entryId: q.id, ...answers }, (r) => { sent(); return { text: sentText(q.routine ?? "Bean", r) }; })} />
            ))}
            {question && !w.answerable ? (
              <ol class="bean-work-questions">
                {question.payload.questions.map((q, i) => (
                  <li key={i}>{q.text}<ul>{q.options.map((o, j) => <li key={j}>{o}{q.recommended === j ? " (recommended)" : ""}</li>)}</ul></li>
                ))}
              </ol>
            ) : null}
            {media.length > 0 ? files(media) : reports.length > 0 ? files(reports)
              : w.summary ? <div class="bean-work-prose"><Markdown text={w.summary} /></div> : question || forms.length > 0 || w.chat ? null : <p class="bean-desk-dim">No files and no summary were handed in.</p>}
            {list(listed)}
          </div>
          <aside class="bean-work-panel" aria-label="Decide">
            {asks(w, media.length + reports.length > 0 && w.summary ? <Markdown text={w.summary} /> : null, question)}
            {/* What was typed stays in reach when the work has moved on meanwhile. */}
            {form && (w.ask !== "accept" || !w.sendTo || w.sendTo.problem) && text ? formBox(w, form) : null}
            <p class="bean-work-status" role="status" tabIndex={-1} ref={status}>
              {message?.text}{message?.undo && w.state === "closed" ? <> <button type="button" class="bean-desk-link" aria-disabled={off} onClick={reopen}>Undo</button></> : null}
              {message?.newer ? <> <button type="button" class="bean-desk-link" onClick={() => open(message.newer!)}>Open it</button></> : null}
            </p>
            {notes.map((n) => <p key={n} class="bean-work-note">{n}</p>)}
          </aside>
        </div>
        <WorkPath detail={detail} routines={routines} states={desk.data?.states ?? {}} open={open} openRun={openRun} />
        {media.length > 0 ? report(reports) : null}
        {earlier.length > 0 ? <Earlier count={earlier.length}>{() => <>{files(old.media)}{report(old.reports)}{list(old.listed)}</>}</Earlier> : null}
      </>
    );
  };

  return (
    <main class="bean-desk bean-work" onClick={openLink}>
      <div class="bean-desk-wrap">
        <div class="bean-work-top">
          <div class="bean-desk-main">
            <p class="bean-work-crumbs">
              <button type="button" class="bean-work-back" aria-label={`Back to ${from}`} onClick={back}><span aria-hidden="true">‹</span> {from}</button>
              {w ? (
                <>
                  <span><i class="bean-desk-spine" style={{ background: spineAt(desk.projects.findIndex((p) => p.name === w.project)) }} aria-hidden="true" />{w.project ?? "No project"}</span>
                  {detail?.parent ? <span>Part of {workLink(detail.parent)}</span> : null}
                  {w.ref ? <span>{ticketUrl(w) ? <a class="bean-work-ref" href={ticketUrl(w)}>{shortRef(w.ref)}</a> : shortRef(w.ref)}</span> : null}
                  {/* The panel says it; shown only where that is below the result. */}
                  <span class={`bean-desk-word${w.ask === "stuck" ? " bean-desk-word--stuck" : ""}`}>{stateWord(w, now)}</span>
                </>
              ) : null}
            </p>
            <h1 class="bean-desk-heading" tabIndex={-1} ref={heading}>{w ? titleOf(w) : got ? "This work is gone" : error ? "Couldn't load this work" : "Loading…"}</h1>
            {away || error ? <p class="bean-desk-dim">{away ?? <>{w ? "Couldn't refresh." : error} <button type="button" class="bean-desk-link" onClick={() => void refresh()}>Retry</button></>}</p> : null}
          </div>
          {w && (!w.chat?.threadId || detail!.files.length > 0) ? (
            <ChipMenu chipLabel="More" ariaLabel="More actions" chipClass="bean-btn bean-btn--ghost bean-work-more" disabled={off} menuWidth={260}>
              {(close) => (
                <div class="bean-chip-menu-list" role="group" aria-label="More actions">
                  {/* A chat's work goes by the chat's name. */}
                  {w.chat?.threadId ? null : <button type="button" class="bean-chip-menu-row" onClick={() => { close(); setTitle(w.title); }}>Rename</button>}
                  {w.combinable ? <button type="button" class="bean-chip-menu-row" onClick={() => { close(); setCombining(true); }}>Combine with…</button> : null}
                  {detail!.files.map((f) => <button key={f.id} type="button" class="bean-chip-menu-row" onClick={() => { close(); setRemoving(f); }}>Remove file: {f.name}</button>)}
                </div>
              )}
            </ChipMenu>
          ) : null}
        </div>
        {title !== undefined ? (
          <form class="bean-work-inline" ref={(el) => { inline.current = el; }} onSubmit={(e) => { e.preventDefault(); void rename(); }} onKeyDown={(e) => { if (e.key === "Escape") closeInline(); }}>
            <input class="bean-input--boxed" aria-label="Title" maxLength={200} value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
            <button type="submit" class="bean-btn" aria-disabled={off || !title.trim()}>Save</button>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={closeInline}>Cancel</button>
          </form>
        ) : null}
        {removing ? (
          <div class="bean-work-inline" ref={(el) => { inline.current = el; }} role="group" aria-label={`Remove ${removing.name}`}>
            <span>Remove {removing.name}? Bean&apos;s copy can&apos;t be restored.</span>
            {button("Keep it", closeInline)}
            {button("Remove file", () => void remove(removing), false)}
          </div>
        ) : null}
        {combining && w ? (
          <CombineBox key={w.id} work={w} off={off} cancel={closeInline} combine={(into) => void act({ kind: "combine", into: into.id }, () => { setCombining(false); return { text: `Combined with "${into.title}".` }; })} />
        ) : null}
        {page()}
      </div>
    </main>
  );
}

/** Files of earlier runs, read only once they are opened. */
function Earlier({ count, children }: { count: number; children: () => ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <details class="bean-desk-section" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{count} file{count === 1 ? "" : "s"} from earlier runs</summary>
      {open ? <div class="bean-work-result">{children()}</div> : null}
    </details>
  );
}
