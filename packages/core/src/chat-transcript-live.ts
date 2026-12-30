// Node-free, part of `@bean/core/chat-transcript`: how live agent sessions move the transcript — their streaming
// bubbles, "Not read yet" marks, catch-up cursors and a row's recipients. Pure: ids and times come from the caller.
import { userLiveFor, userTargets, withoutPending, type AgentCursor, type AgentId, type ChatItem, type LiveStamp, type NextId, type PerLive, type UserItem } from "./chat-transcript.js";
import type { LiveCli } from "./live-session.js";

type ReplyItem = Extract<ChatItem, { kind: "reply" }>;

/** live-session.ts's LIVE_CLIS, for node-free code. */
export const LIVE_AGENTS: readonly LiveCli[] = ["claude", "codex", "opencode", "agy"];
export const isLiveAgent = (a: unknown): a is LiveCli => LIVE_AGENTS.includes(a as LiveCli);

/** The CLI's own session, for Continue live once the session ends. */
export interface LiveReceipt { sessionId: string; agent: LiveCli; label: string }

/** What happened in a live session, as its chat learns it (the host's `LiveEvent` adds the chat and a counter).
 * `sessionId` is Bean's own id for the session; the CLI's id travels only in the `session` receipt. */
export type LiveUpdate = { sessionId: string; agent: LiveCli } & (
  // `waiting` = a lazy resume (no opening turn): the agent waits on the user's first send.
  // `requestId` = the liveStart request's own id, echoed so a reconnecting remote shell pairs it.
  | { type: "started"; projectPath: string; scratch?: true; handedOver: number; waiting?: true; requestId?: string }
  | { type: "output"; line: string }
  // One completed agent message's prose — shown in the bubble; `output` is only its tool steps.
  | { type: "text"; text: string }
  // A turn began — also a queued one, right after the last `turn` (the renderer's Stop shows from here).
  | { type: "turn-start" }
  // The agent picked up `count` of the session's sent messages (the opening one included) — mid-turn
  // for claude, at the queued turn's spawn for per-turn CLIs (#746: "Not read yet" clears, the bubble splits).
  | { type: "consumed"; count: number }
  // `images` = absolute paths of images the agent generated this turn (codex/agy) — paths only; the
  // renderer loads them through chatPreviewFile. An older shell ignores it.
  // `key` (#1583) = this final's bound-log key (core liveTurnKey): a linked chat's host writes it there, the
  // desk keeps it on the reply so a pulled copy is deduped.
  | { type: "turn"; result: string; durationMs?: number; costUsd?: number; failed?: string; interrupted?: true; images?: string[]; key?: string }
  | { type: "session"; receipt: LiveReceipt }
  // stopped = End / window close; ended = idle timeout or a clean exit on its own; failed = crash.
  // `key` (#1583): the end's bound-log key (ended/failed only — a stop isn't logged).
  // `by: "discord"` (#1585): a stop the owner typed in the linked thread, not the desk's own.
  | { type: "ended"; reason: "stopped" | "ended" | "failed"; error?: string; key?: string; by?: "discord" }
);

export const TAIL_LINES = 30;

export function turnFooter(t: { durationMs?: number; costUsd?: number; failed?: string; interrupted?: true }): string {
  // Ahead of failed: a stopped turn is the user's doing, not a failure.
  if (t.interrupted) return "— turn interrupted";
  if (t.failed) return `— turn failed: ${t.failed}`;
  const parts = [
    ...(t.durationMs !== undefined ? [`${(t.durationMs / 1000).toFixed(1)}s`] : []),
    ...(t.costUsd !== undefined ? [`$${t.costUsd.toFixed(2)}`] : []),
  ];
  return parts.length ? `— turn done (${parts.join(", ")})` : "— turn done";
}

/** A streaming bubble for the session, unless one is already open (a queued message joins it). */
export function ensureStreaming(items: ChatItem[], session: string, agent: LiveCli, id: string, at: string): ChatItem[] {
  if (items.some((it) => it.kind === "reply" && it.session === session && it.streaming)) return items;
  return [...items, { kind: "reply", id, text: "", agent, session, tail: [], streaming: true, at }];
}

/** The agent picked up `count` messages sent to session `key` (#746): their oldest `count` pending
 * rows clear. If the session's open bubble sits above the newest cleared row, it closes there — kept
 * without a footer when it has content, dropped when empty — and the Working bubble reopens below,
 * so the agent's output after pickup reads under the message it answers. Clears nothing = no change. */
export function consumeLive(items: ChatItem[], session: string, key: string, agent: LiveCli, count: number, id: string, at: string): ChatItem[] {
  const cleared = items.flatMap((it, i) => (it.kind === "user" && it.pending?.[agent] === key ? [i] : [])).slice(0, Math.max(0, count));
  const newest = cleared.at(-1);
  if (newest === undefined) return items;
  const open = items.findLastIndex((it) => it.kind === "reply" && it.session === session && it.streaming);
  const next = items.flatMap((it, i): ChatItem[] => {
    if (it.kind === "user" && cleared.includes(i)) return [withoutPending(it, agent)];
    if (i === open && open < newest && it.kind === "reply") return it.display || it.tail?.length ? [{ ...it, streaming: false }] : [];
    return [it];
  });
  return ensureStreaming(next, session, agent, id, at);
}

/** Fold a live event into the transcript. Rows about the session (handoff, end, failure) are the
 * caller's: this only touches the session's own bubbles, so a late event from an ended session
 * still closes its bubble without speaking for the current mode. */
export function applyLiveEvent(items: ChatItem[], e: LiveUpdate, nextId: NextId, at: string): ChatItem[] {
  const open = items.findLastIndex((it) => it.kind === "reply" && it.session === e.sessionId && it.streaming);
  const patch = (fn: (it: ReplyItem) => ChatItem): ChatItem[] =>
    items.map((it, i) => (i === open && it.kind === "reply" ? fn(it) : it));
  if (e.type === "started") return ensureStreaming(items, e.sessionId, e.agent, nextId(), at);
  // consumed is the caller's (consumeLive): only it knows which rows belong to the session.
  if (e.type === "session" || e.type === "turn-start" || e.type === "consumed") return items;
  // The agent's messages show as `display`; `text` stays the turn's final result, so history
  // (chatTurns) and saved chats never lose the answer behind long progress prose.
  if (e.type === "text") {
    if (open < 0) return [...items, { kind: "reply", id: nextId(), text: "", display: e.text, agent: e.agent, session: e.sessionId, tail: [], streaming: true, at }];
    return patch((it) => ({ ...it, display: it.display ? `${it.display}\n\n${e.text}` : e.text }));
  }
  if (e.type === "output") {
    // Prose arrives as `text` events; the collapsed steps keep only the `▸ tool` parts.
    const tools = e.line.split(" · ").filter((part) => part.startsWith("▸ "));
    if (!tools.length) return items;
    if (open < 0) return [...items, { kind: "reply", id: nextId(), text: "", agent: e.agent, session: e.sessionId, tail: tools.slice(-TAIL_LINES), stepCount: tools.length, streaming: true, at }];
    return patch((it) => ({
      ...it,
      tail: [...(it.tail ?? []), ...tools].slice(-TAIL_LINES),
      stepCount: (it.stepCount ?? it.tail?.length ?? 0) + tools.length,
    }));
  }
  if (e.type === "turn") {
    // A key names one turn: a replay of it never lands a second reply.
    if (e.key && items.some((it) => it.kind === "reply" && it.turnKey === e.key)) return items;
    const done = { text: e.result, footer: turnFooter(e), streaming: false, ...(e.images?.length ? { agentImages: e.images } : {}), ...(e.key ? { turnKey: e.key } : {}) };
    if (open < 0) return [...items, { kind: "reply", id: nextId(), agent: e.agent, session: e.sessionId, tail: [], ...done, at }];
    // The final answer is usually the last streamed message already — don't show it twice.
    // agy's `result.response` joins every agent_response step with `\n` while `display` joined
    // them with `\n\n`, so compare normalized lines as well as the raw suffix.
    return patch((it) => {
      if (!it.display) return { ...it, ...done };
      const trimmed = e.result.trim();
      const norm = (s: string): string => s.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).join("\n");
      const alreadyShown = it.display.endsWith(trimmed) || (trimmed !== "" && norm(it.display).endsWith(norm(trimmed)));
      return { ...it, ...done, display: alreadyShown ? it.display : `${it.display}\n\n${e.result}` };
    });
  }
  // ended: no turn is coming for an open bubble, and the child is gone — Continue live may run.
  if (open < 0 && !items.some((it) => it.kind === "status" && it.exiting === e.sessionId)) return items;
  return items.map((it) => {
    if (it.kind === "reply" && it.session === e.sessionId && it.streaming) return { ...it, streaming: false, footer: "— turn interrupted" };
    if (it.kind === "status" && it.exiting === e.sessionId) { const { exiting: _, ...rest } = it; return rest; }
    return it;
  });
}

// Catch-up cursors (#1452). A chat message an agent is caught up on: a completed handoff item that isn't
// its own (a message to it, its reply). Home posts, owner-DM rows, summaries, cards and status rows never are
// — but a linked chat's pulled Discord rows are (#1583), bar this agent's own finals.
export const deltaCandidate = (it: ChatItem, agent: LiveCli): boolean =>
  it.kind === "user" ? !userTargets(it).includes(agent)
  : it.kind === "dm" ? boundRow(it) && it.agent !== agent
  : it.kind === "reply" && !it.streaming && it.agent !== agent;
/** A linked chat's pulled Discord row someone said (#1577: bound rows carry `gen`; Home's DM rows don't). */
export const boundRow = (it: Extract<ChatItem, { kind: "dm" }>): boolean => it.gen !== undefined && it.role !== "status";
// Another speaker's bubble still streaming: it completes in place later, so a cursor can't pass it.
const stillComing = (it: ChatItem, agent: LiveCli): boolean => it.kind === "reply" && it.streaming === true && it.agent !== agent;

/** A session's cursor: the one on its agent's newest reply that belongs to that CLI session — another
 * session of the same CLI (a different receipt) never stands in for it. */
export const cursorOf = (items: readonly ChatItem[], agent: LiveCli, session: string | undefined): AgentCursor | undefined =>
  items.findLast((it): it is ReplyItem => it.kind === "reply" && it.agent === agent && it.cursor !== undefined && it.cursor.session === session)?.cursor;

/** The cursor once a turn that carried `ids` completed: the anchor moves past every item that is seen
 * or isn't news to this agent, stopping at the first unseen message or a bubble still streaming; seen
 * ids past it stay listed. */
export function commitCursor(items: readonly ChatItem[], agent: LiveCli, cursor: AgentCursor | undefined, ids: Iterable<string>, session?: string): AgentCursor {
  const seen = new Set([...(cursor?.seen ?? []), ...ids]);
  // A lost anchor starts over from the oldest kept item (the recap just covered it).
  let at = cursor?.anchor === undefined ? -1 : items.findIndex((it) => it.id === cursor.anchor);
  while (at + 1 < items.length) {
    const it = items[at + 1]!;
    if (!seen.has(it.id) && (deltaCandidate(it, agent) || stillComing(it, agent))) break;
    at++;
  }
  const after = new Set(items.slice(at + 1).map((it) => it.id));
  const rest = [...seen].filter((id) => after.has(id));
  return { ...(session ? { session } : {}), ...(at >= 0 ? { anchor: items[at]!.id } : {}), ...(rest.length ? { seen: rest } : {}) };
}

/** A successful `turn` of session `sessionId` (Bean's id; `cli` = its CLI session, the receipt): its
 * completed reply carries that session's cursor with `ids` (what that turn was handed) committed.
 * Interrupted or failed turns never get here. */
export function commitTurn(items: ChatItem[], sessionId: string, agent: LiveCli, ids: Iterable<string>, cli?: string): ChatItem[] {
  const at = items.findLastIndex((it) => it.kind === "reply" && it.session === sessionId && !it.streaming);
  const reply = items[at];
  if (reply?.kind !== "reply") return items;
  const cursor = commitCursor(items, agent, cursorOf(items, agent, cli), ids, cli);
  if (JSON.stringify(cursor) === JSON.stringify(reply.cursor)) return items;
  return items.map((it) => (it === reply ? { ...reply, cursor } : it));
}

/** A user row readdressed to `targets` in its canonical form (one live agent = `to`/`live`, Bean alone =
 * neither, more = `targets`/`lives`), keeping each kept agent's session stamp; `stamp` adds one for `add`. */
export function withTargets(it: UserItem, targets: readonly AgentId[], add?: { agent: LiveCli; stamp?: LiveStamp }): UserItem {
  const { to: _t, live: _l, targets: _ts, lives: _ls, ...rest } = it;
  const lives: PerLive<LiveStamp> = {};
  for (const a of targets.filter(isLiveAgent)) {
    const s = a === add?.agent && add.stamp ? add.stamp : it.lives?.[a] ?? (it.to === a ? it.live : undefined);
    if (s) lives[a] = s;
  }
  if (targets.length === 1) {
    const only = targets[0]!;
    if (!isLiveAgent(only)) return rest;
    return { ...rest, to: only, ...(lives[only] ? { live: lives[only] } : {}) };
  }
  return { ...rest, targets: [...targets], ...(Object.keys(lives).length ? { lives } : {}) };
}

/** `cli`'s confirmed session on a row it was sent to (a row not — yet — addressed to it is unchanged). */
export function stampLive(it: UserItem, cli: LiveCli, stamp: LiveStamp): UserItem {
  const to = userTargets(it);
  if (!to.includes(cli)) return it;
  return to.length > 1 ? { ...it, lives: { ...it.lives, [cli]: stamp } } : { ...it, live: stamp };
}

/** Where a live session of `agent` is recorded in the chat: an ended one's status-row receipt, a
 * message the session confirmed (`live`, saved as soon as its id arrived — success or not), or the
 * session a completed reply's cursor belongs to. */
const sessionOf = (it: ChatItem, agent: LiveCli): string | undefined =>
  it.kind === "status" && it.receipt?.agent === agent ? it.receipt.sessionId
  : it.kind === "user" ? userLiveFor(it, agent)?.session
  : it.kind === "reply" && it.agent === agent ? it.cursor?.session : undefined;

/** The session `@agent` picks up again (#1452): the newest live session of that CLI recorded in this
 * chat, unless refused (`rejected`: the user then gets a fresh start — never an older one). Delegate
 * receipts never auto-resume. `exiting` = its child is still stopping; `project` = where it ran, when
 * a message it confirmed says (the caller starts fresh if the chat is on another one). Undefined = start fresh. */
export function resumableReceipt(items: readonly ChatItem[], agent: LiveCli, rejected: ReadonlySet<string>):
  { sessionId: string; exiting: boolean; project?: string } | undefined {
  const at = items.findLastIndex((it) => sessionOf(it, agent) !== undefined);
  const it = items[at];
  const sessionId = it && sessionOf(it, agent);
  if (!sessionId || rejected.has(sessionId)) return undefined;
  const stamped = items.find((x): x is UserItem => x.kind === "user" && userLiveFor(x, agent)?.session === sessionId);
  const project = stamped && userLiveFor(stamped, agent)?.project;
  return { sessionId, exiting: it.kind === "status" && it.exiting !== undefined, ...(project !== undefined ? { project } : {}) };
}
