import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Fragment } from "preact";
import type { DeskRefusal } from "@bean/core";
import { CopyButton } from "../../shared/CopyButton.js";
import { Markdown } from "../../shared/Markdown.js";
import { AgentAvatar, AGENT_NAMES, agentLabel } from "../../shared/AgentAvatar.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { coreOffline, useCoreStatus } from "../../shared/core-status.js";
import type { SyncedChatRow } from "@bean/core";
import type { SyncedChatListing } from "@bean/host";
import { TranslateButton, TranslationBubble } from "./TranslationBubble.js";
import { messageText, syncedRowKeys, useTranslations } from "./translate.js";

/** Renderer copy of core's MAX_DESK_TEXT (desk.ts) — the renderer can't import core values. */
export const MAX_DESK_TEXT = 4000;

export const SURFACE_NAMES = { discord: "Discord", teams: "Teams" } as const;

/** Sidebar/header key for a synced chat — never a UUID, so it can't collide with a desktop thread. */
export const syncedKey = (l: { surface: string; conversationId: string }): string => `${l.surface}:${l.conversationId}`;
/** A switch target that's a synced chat's key, not a desktop thread id or a ChatWindow keyword. */
export const isSyncedKey = (target: string): boolean => /^(discord|teams):/.test(target);

/** The kind chip: DM, a thread's name, `#channel`, a Teams post's title — `· archived` for what
 * `/new` left behind, else `· live` while a session runs. */
export function kindChip(l: SyncedChatListing): string {
  const base = l.kind === "dm" ? "DM" : l.kind === "channel" ? `#${l.title}` : l.title;
  return l.archived ? `${base} · archived` : l.live ? `${base} · live` : base;
}

export const REFUSAL_TEXT: Record<DeskRefusal, string> = {
  "too-long": `Too long — ${MAX_DESK_TEXT.toLocaleString()} characters at most.`,
  "not-eligible": "This chat belongs to a different owner now — nothing was sent.",
  "queue-full": "The live session has too many messages queued — try again in a moment.",
  "channel-busy": "Someone else is driving the live session here — nothing was sent.",
  "cli-missing": "The bot can't find that agent's CLI — nothing was sent.",
  "no-record": "The bot has no record of this chat — nothing was sent.",
  "post-failed": "Couldn't post the message there — nothing was sent.",
  "bot-busy": "The bot is busy with other desk messages — try again in a moment.",
  "main-conversation": "This DM is part of your main conversation now — message it there. Nothing was sent.",
  // A linked desk chat's steer only (#1589); the synced view never pins a generation.
  "stale-generation": "This chat isn't linked to that thread any more — nothing was sent.",
  "no-session": "That session has ended — nothing was sent.",
};

/** A Continue live refusal reads differently from a turn's for the codes that mean something else here. */
export const RESUME_REFUSAL_TEXT: Record<DeskRefusal, string> = {
  ...REFUSAL_TEXT,
  "channel-busy": "A live session is already running there.",
  "no-record": "The bot has no record of that session — it can't be continued.",
  "cli-missing": "The bot can't find that agent's CLI — the session wasn't continued.",
};

/** An archive → read-only whatever the bot does; bot down → read-only; a live session → steer;
 * otherwise a Bean turn (after a session ended, the placeholder says so). */
export function composerState(l: SyncedChatListing, botRunning: boolean, rows: SyncedChatRow[], beanName = "Bean"): { readOnly: boolean; placeholder: string } {
  const surface = SURFACE_NAMES[l.surface];
  if (l.archived) return { readOnly: true, placeholder: "Archived after /new — read only" };
  if (!botRunning) return { readOnly: true, placeholder: `Start the ${surface} bot to continue this chat` };
  if (l.live) return { readOnly: false, placeholder: "Steer the live session…" };
  if (l.liveCli || rows.some((r) => r.role === "agent")) return { readOnly: false, placeholder: `Session ended — Continue live, or message ${beanName}` };
  return { readOnly: false, placeholder: `Message ${beanName}` };
}

/** A live turn is in flight: the session runs and the transcript ends on a user line (the bot
 * stores the steer at once, the agent's reply only when the turn completes). Its progress streams
 * to the platform only, so without this the desk shows nothing for the whole turn.
 * ponytail: transcript heuristic — a failed turn (no reply stored) stays lit until the next reply or
 * session end, and a second queued turn goes dark once the first reply lands ([A, B, reply A]). The
 * transcript can't tell that from a merged reply to both; the fix is a per-turn activity phase from
 * the bot's typing state (LiveSessionRegistry.startTyping/stopTyping) pushed to the desk. */
export function liveTurnRunning(l: SyncedChatListing, rows: SyncedChatRow[]): boolean {
  return l.live && !l.archived && rows[rows.length - 1]?.role === "user";
}

const userCount = (rows: SyncedChatRow[], text: string): number =>
  rows.filter((r) => r.role === "user" && !r.name && r.text.trim() === text).length;

interface Props {
  listing: SyncedChatListing;
  botRunning: boolean;
  /** Bumped by the shell when main says this conversation changed — re-reads the transcript. */
  version: number;
  /** A desk turn of ours is waiting for its line to land (the sidebar spinner). */
  onWorking: (working: boolean) => void;
  /** `/new` archived this conversation's earlier history into another sidebar entry. */
  hasArchive: boolean;
  /** The reply typed here before a switch away (#1197): the shell keeps it for this window's lifetime. */
  draft?: string;
  onDraft: (text: string) => void;
  /** Why this view is shown instead of a desk chat (#1588: an adopt the core refused). */
  notice?: string;
  /** Open here (#1588): adopt this thread as a desk chat. */
  onOpenHere?: () => void;
}

/** #1588: the footer of a Discord row that can't open as a desk chat. */
export const READ_ONLY_FOOT = "Read-only here: only your threads with a live session open as desk chats.";

/** The Open here banner shows once the shown row turns adoptable — never for one that already was. */
export function useAdoptOffer(adoptable: boolean): boolean {
  const was = useRef(adoptable);
  const [offer, setOffer] = useState(false);
  useEffect(() => {
    if (adoptable && !was.current) setOffer(true);
    else if (!adoptable) setOffer(false);
    was.current = adoptable;
  }, [adoptable]);
  return offer;
}

/** A synced chat's transcript, desk turns and session controls. */
export function useSyncedChat({ listing, botRunning, version, onWorking, draft = "", onDraft, notice }: Props) {
  const mountId = useMemo(() => crypto.randomUUID(), []);
  const beanName = usePersonaName();
  const surface = SURFACE_NAMES[listing.surface];
  const [rows, setRows] = useState<SyncedChatRow[]>([]);
  // Sent, not yet in the transcript: shown as pending bubbles. `seen` = matching lines at send time.
  const [pending, setPending] = useState<Array<{ id: number; text: string; seen: number }>>([]);
  const [errors, setErrors] = useState<Array<{ id: number; text: string }>>([]);
  const [text, setTextState] = useState(draft);
  const setText = (v: string): void => { setTextState(v); onDraft(v); };
  // Continue live sent, waiting for the bot's `live start` (listing.live) or a refusal. The ref
  // stops a second click before the re-render.
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const seq = useRef(0);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    window.bean.chatAttach(mountId);
    return () => window.bean.chatRelease(mountId);
  }, []);
  useEffect(() => {
    let stale = false;
    window.bean.syncedChatGet(listing.surface, listing.conversationId, mountId).then(
      (next) => {
        if (stale) return;
        setRows(next);
        setPending((p) => p.filter((x) => userCount(next, x.text) <= x.seen));
      },
      (err: unknown) => { if (!stale) setErrors((e) => [...e, { id: ++seq.current, text: `Couldn't load this chat: ${err instanceof Error ? err.message : String(err)}` }]); },
    );
    return () => { stale = true; };
  }, [version]);
  // Opening ends when the session shows up live, or the bot goes away (its ack can't come now).
  useEffect(() => {
    if (!listing.live && botRunning) return;
    openingRef.current = false;
    setOpening(false);
  }, [listing.live, botRunning]);
  useEffect(() => { onWorking(pending.length > 0); }, [pending.length > 0]);
  useEffect(() => () => onWorking(false), []);
  // A remote core this shell can't reach (reconnecting, busy, taken over): read-only like ChatPanel's
  // composer, so a Send can't clear a draft the core will refuse.
  const core = useCoreStatus();
  const offline = coreOffline(core);
  const state = composerState(listing, botRunning, rows, beanName);
  // A refused adopt (#1588) shows the thread read-only: no desk turns, no session controls.
  const fallback = notice !== undefined;
  const readOnly = state.readOnly || offline || fallback;
  const placeholder = offline ? `Waiting for ${core.kind === "remote" ? core.host : "the core"}…` : fallback ? "Read only here" : state.placeholder;
  const sendable = (value: string): boolean => !readOnly && value.trim().length > 0 && value.length <= MAX_DESK_TEXT;

  /** `keepDraft`: End sends `stop` without clearing what's typed. False when it wasn't sent. */
  const send = async (value: string, keepDraft = false): Promise<boolean> => {
    if (!sendable(value)) return false;
    const trimmed = value.trim();
    const id = ++seq.current;
    setPending((p) => [...p, { id, text: trimmed, seen: userCount(rowsRef.current, trimmed) }]);
    if (!keepDraft) setText("");
    const r = await window.bean.syncedChatSend(listing.surface, listing.conversationId, trimmed, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    if ("ok" in r) return true;
    setPending((p) => p.filter((x) => x.id !== id));
    setErrors((e) => [...e, {
      id,
      text: "refused" in r ? REFUSAL_TEXT[r.refused]
        : `Not confirmed by the ${surface} bot (${r.failed}). Check ${surface} before sending again.`,
    }]);
    return false;
  };

  // End = the platform's own `stop` command sent as a desk turn (the bot runs it, never steers it).
  // Disabled until the session drops out of the listing, so a second click can't reach Bean as a
  // plain `stop` turn once nothing is live.
  const [ending, setEndingState] = useState(false);
  const endingRef = useRef(false); // stops a second click before the re-render
  const setEnding = (v: boolean): void => { endingRef.current = v; setEndingState(v); };
  useEffect(() => { if (!listing.live) setEnding(false); }, [listing.live]);
  const end = async (): Promise<void> => {
    if (endingRef.current) return;
    setEnding(true);
    if (!(await send("stop", true))) setEnding(false);
  };

  const continueLive = async (): Promise<void> => {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    const r = await window.bean.syncedChatResume(listing.surface, listing.conversationId, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    // Ok stays "Opening…" until the bot reports the session (listing.live hides the button).
    if ("ok" in r) return;
    openingRef.current = false;
    setOpening(false);
    setErrors((e) => [...e, {
      id: ++seq.current,
      text: "refused" in r ? RESUME_REFUSAL_TEXT[r.refused]
        : `Not confirmed by the ${surface} bot (${r.failed}). Check ${surface} before trying again.`,
    }]);
  };

  return { beanName, surface, rows, pending, errors, text, setText, opening, ending, readOnly, placeholder, sendable, send, end, continueLive };
}

/** A Discord/Teams conversation shown in the chat window: its stored transcript, and desk turns
 * sent through the bot. Never saved to desktop history, no incognito, no memory capture — the
 * bot keeps its own (see .memory/project-desktop-chat-history.md → "Synced chats"). */
export function SyncedChat(props: Props) {
  const { listing, botRunning, hasArchive, notice, onOpenHere } = props;
  const offer = useAdoptOffer(listing.adoptable);
  const { beanName, surface, rows, pending, errors, text, setText, opening, ending, readOnly, placeholder, sendable, send, end, continueLive } = useSyncedChat(props);
  const fallback = notice !== undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  // Grow/shrink the composer with its content, like ChatPanel's resizeInput (the CSS max-height on
  // .bean-input--composer caps it). Keyed on `text`, so a send's clear shrinks it back too.
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  // Follow new output only while near the bottom (like ChatPanel), so it can't drag the view off a
  // find match the user scrolled to; a message the user just sent always snaps down.
  const atBottomRef = useRef(true);
  const sentRef = useRef(0);
  const translations = useTranslations();
  const keys = useMemo(() => syncedRowKeys(rows), [rows]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && (atBottomRef.current || pending.length > sentRef.current)) el.scrollTop = el.scrollHeight;
    sentRef.current = pending.length;
  }, [rows, pending, errors]);
  const over = text.length > MAX_DESK_TEXT;

  return (
    <div class="bean-chat bean-chat--synced">
      <div class="bean-chat-meta">
        <span class="bean-chat-sidebar-badge">{surface}</span>
        <span class="bean-chat-name">{kindChip(listing)}</span>
      </div>
      <div
        class="bean-chat-scroll"
        ref={scrollRef}
        onScroll={(e) => { const el = e.currentTarget; atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
      >
        {rows.length === 0 && pending.length === 0 ? <div class="bean-panel-empty">{hasArchive ? "Fresh start — the earlier conversation is in the archived entry." : "Nothing here yet."}</div> : null}
        {rows.map((r, i) => {
          const key = keys[i]!;
          if (r.role === "status") return <div key={key} class="bean-status bean-status--info">{r.text}</div>;
          // Translate (#1323) and Copy (#1847), in an archived or bot-stopped chat too: the hover bar and the card under the bubble.
          const t = translations.shown.get(key);
          const actions = messageText(r.text) !== undefined ? (
            <div class="bean-reactions">
              <div class="bean-reactions-card" role="group" aria-label="Message actions">
                <TranslateButton on={!!t} onClick={() => translations.toggle(key, r.text)} />
                <CopyButton class="bean-reaction bean-reaction--icon bean-reaction--copy" label="Copy" text={r.text} />
              </div>
            </div>
          ) : null;
          const translation = t ? <TranslationBubble t={t} beanName={beanName} user={r.role === "user"} follow={() => atBottomRef.current} onRetry={() => translations.retry(key, r.text)} /> : null;
          if (r.role === "user") {
            return (
              <Fragment key={key}>
                <div class={`bean-bubble bean-bubble--user${actions ? " bean-reactable" : ""}`}>
                  {r.name ? <strong>{r.name}: </strong> : <span class="bean-sr-only">You: </span>}
                  {r.text}
                  {actions}
                </div>
                {translation}
              </Fragment>
            );
          }
          const agent = r.role === "agent" ? r.agent ?? "bean" : "bean";
          return (
            <div key={key} class="bean-chat-row">
              <span class="bean-chat-row-avatar">
                {rows[i - 1]?.role !== r.role ? <AgentAvatar agent={agent} /> : null}
              </span>
              <div class="bean-chat-stack">
                <div class={`bean-bubble bean-bubble--bean${actions ? " bean-reactable" : ""}`}>
                  <span class="bean-sr-only">{agentLabel(agent, beanName)}: </span>
                  <Markdown text={r.text} copyCode />
                  {actions}
                </div>
                {translation}
              </div>
            </div>
          );
        })}
        {pending.map((p) => (
          <div key={`p${p.id}`} class="bean-bubble bean-bubble--user bean-bubble--pending">
            <span class="bean-sr-only">You (sending): </span>
            {p.text}
          </div>
        ))}
        {pending.length > 0 ? (
          <div class="bean-chat-row">
            <span class="bean-chat-row-avatar"><AgentAvatar agent="bean" bob /></span>
            <div class="bean-bubble bean-bubble--bean bean-bubble--working">Sent to {surface}<span class="bean-dots"><span /><span /><span /></span></div>
          </div>
        ) : liveTurnRunning(listing, rows) ? (
          <div class="bean-chat-row">
            <span class="bean-chat-row-avatar"><AgentAvatar agent={listing.liveCli ?? "claude"} bob /></span>
            <div class="bean-bubble bean-bubble--bean bean-bubble--working">
              {AGENT_NAMES[listing.liveCli ?? "claude"]} is working — progress shows in {surface}<span class="bean-dots"><span /><span /><span /></span>
            </div>
          </div>
        ) : null}
        {errors.map((e) => <div key={`e${e.id}`} class="bean-status bean-status--error">{e.text}</div>)}
        {notice ? <div class="bean-status bean-status--error">{notice}</div> : null}
      </div>
      {offer && onOpenHere ? (
        <div class="bean-status bean-status--info bean-chat-adopt-offer">
          This thread has a live session — open it as a desk chat to work on it here{" "}
          <button type="button" class="bean-status-action" onClick={onOpenHere}>Open here</button>
        </div>
      ) : null}
      <div class="bean-chat-input">
        {listing.archived || fallback ? null : !botRunning ? (
          <div class="bean-status bean-status--info">The {surface} bot isn't running — start it in Settings to continue this chat here.</div>
        ) : listing.live ? (
          <div class="bean-agent-banner">
            <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
            <AgentAvatar agent={listing.liveCli ?? "claude"} size={16} />
            <span>{AGENT_NAMES[listing.liveCli ?? "claude"]} · live in {surface}</span>
            <button type="button" class="bean-status-action" disabled={ending} onClick={() => void end()}>
              {ending ? "Ending…" : "End"}
            </button>
          </div>
        ) : listing.resumable ? (
          <div class="bean-status bean-status--info">
            Session ended{" · "}
            <button type="button" class="bean-status-action" disabled={opening} onClick={() => void continueLive()}>
              {opening ? "Opening…" : "Continue live"}
            </button>
          </div>
        ) : null}
        <div class="bean-chat-input-shell">
          <textarea
            ref={inputRef}
            class="bean-input bean-input--composer"
            rows={1}
            placeholder={placeholder}
            disabled={readOnly}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // The textarea's own value: a key can land before the input event's re-render.
                void send(e.currentTarget.value);
              }
            }}
          />
          <div class="bean-chat-composer-bar">
            <span class={`bean-chat-synced-count${over ? " bean-chat-synced-count--over" : ""}`}>
              {text.length.toLocaleString()} / {MAX_DESK_TEXT.toLocaleString()}
            </span>
            <button type="button" class="bean-send" aria-label="Send" disabled={!sendable(text)} onClick={() => void send(text)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
            </button>
          </div>
        </div>
        <div class="bean-chat-synced-foot">Cards, approvals and memory receipts stay in {surface}.</div>
        {listing.surface === "discord" && !listing.adoptable ? <div class="bean-chat-synced-foot">{READ_ONLY_FOOT}</div> : null}
      </div>
    </div>
  );
}
