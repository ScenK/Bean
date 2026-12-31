import {
  getDispatch, getTodo, hasPendingCard, latestPlanNotice, loadRoutineStates, NOTHING_NEW, LIVE_AGENT_NAMES, planClock, planNoticeOf, HOME_THREAD_ID,
  type ChatItem, type ConverseResult, type HomePosted, type LiveCli, type MissedSprout, type PlanNotice, type PlanUpdate, type SproutDigest,
} from "@bean/core";
import type { Attachments } from "./attachments.js";
import type { ChatRoom } from "./chat-rooms.js";
import type { Phone, PhonePush } from "./phones.js";

// What the phones are told, and when (#1979): the policy over `phones.ts`. See .memory/convention-phone-push.md.

/** A plan that waits for the user or expired (#1948), as every shell and phone words it. Fixed wording only: no agent output,
 * command output or note body ever gets into a notification. Never on their own Pause or steering. */
export function waitingNotice(n: PlanNotice, now = new Date()): { key: string; body: string } | undefined {
  if (n.cause !== "system") return undefined;
  // Once per stop: its push, its row and a replay of either tell the same one.
  const key = `${n.planId}:${n.generation}:${n.stepId}:${n.state}`;
  if (n.state === "expired") return { key, body: `Plan expired at step ${n.step} — continue it from its card.` };
  const until = n.expiresAt === undefined ? "" : ` · expires ${planClock(n.expiresAt, now)}`;
  return { key, body: `${n.state === "checkpoint" ? "Plan waiting for approval" : "Plan paused"} at step ${n.step}${until}` };
}

/** Any move of a chat's plan (#1456): the above, and its finish or failure. */
export function planNotice(e: PlanUpdate, now = new Date()): { key: string; body: string } | undefined {
  if (e.cause !== "system") return undefined;
  const n = e.steps.length;
  if (e.state === "done") return { key: `${e.planId}:done`, body: `Plan finished · ${n} step${n === 1 ? "" : "s"}` };
  if (e.state === "failed") return { key: `${e.planId}:failed`, body: "Plan stopped — a step failed" };
  const waits = planNoticeOf(e.planId, e.steps, e);
  return waits && waitingNotice(waits, now);
}

const PREVIEW_MAX = 140;
/** Enough for a preview, so a long report costs nothing. */
const PREVIEW_READ = 4_000;
const MARKS: [RegExp, string][] = [
  [/!\[[^[\]]*\]\([^()\s]*\)/g, ""],
  [/\[([^[\]]*)\]\([^()\s]*\)/g, "$1"],
  [/^[ \t]*(?:```|~~~).*$/gm, ""],
  [/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, ""],
  [/^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|[-:| \t]*$/gm, ""],
  [/^[ \t]*(?:(?:#{1,6}|>|[-*+])[ \t]+)+/gm, ""],
  [/^\[[ xX]\][ \t]+/gm, ""],
  [/^[ \t]*\|/gm, ""],
  [/\|/g, " "],
  [/\*\*|~~|`|<\/?(?:b|i|u|s|em|strong|code|pre|p|br|sub|sup|details|summary|kbd)\/?>/gi, ""],
  [/(^|[^\w*])[*_]{1,2}(?=\S)([^*_\n]*[^\s*_])[*_]{1,2}(?![\w*])/gm, "$1$2"],
  [/\\([\\`*_{}[\]()#+.!|>~-])/g, "$1"],
];
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The words of a Markdown text on one line, about PREVIEW_MAX characters of them, never cut inside a character. */
export function preview(text: string): string {
  const plain = MARKS.reduce((s, [re, to]) => s.replace(re, to), text.slice(0, PREVIEW_READ)).replace(/\s+/g, " ").trim();
  if (plain.length <= PREVIEW_MAX) return plain;
  let out = "";
  for (const { segment } of graphemes.segment(plain)) {
    if (out.length + segment.length >= PREVIEW_MAX) break;
    out += segment;
  }
  return `${out.trimEnd()}…`;
}

/** Bean's turn that just ended, all of it in its room. */
export interface TurnOver {
  /** Its own id: a retry's is another. */
  op: string;
  /** The row it answers. */
  rowId: string;
  /** Set = nobody asked: Bean told how this run ended (a delegate's task id, a sprout's job id). */
  outcomeOf?: string;
  /** The rows it added. */
  added: readonly ChatItem[];
  /** Absent = it was lost. */
  res?: ConverseResult;
}

export interface NoticesDeps {
  phones: Pick<PhonePush, "reachable" | "tell">;
  view: Pick<Attachments, "isViewingChat" | "shellViewingHome" | "shellViewingReport">;
  /** The install whose off-the-record chat it is. */
  privateOwner: (chatId: string) => string | undefined;
  /** The chat as it is now, `items` while it is open; undefined = there is none any more. */
  chat: (chatId: string) => { title: string; items?: readonly ChatItem[] } | undefined;
  /** How a sprout run a chat asked for went (`jobNews`); undefined = no sprout's. */
  job: (jobId: string, wasQuiet: (runId: string) => boolean) => Promise<JobNews | undefined>;
  now?: () => number;
}

/** What a push is about: `keys` = one phone hears of each once. `skip` is asked right before it goes out. */
interface News { keys: string[]; title: string; body: string; open: { kind: "home" | "chat" | "report"; id?: string; itemId?: string }; skip: (p: Phone) => boolean }

/** The events a phone was told of, the last ones. In memory: nothing told before a restart is told again after it. */
const TOLD_MAX = 5_000;
const ALARM_BUCKET_MS = 3_600_000;
export const runKey = (runId: string): string => `run:${runId}`;
const quietMark = (runId: string): string => `quiet ${runKey(runId)}`;
const todoKey = (todoId: string): string => `todo:${todoId}`;
/** A sprout cut off when Bean stopped: the dispatch it leaves open has no run. */
export const cutKey = (sprout: string): string => `cut:${sprout}`;

/** `keys` = the runs and the todo it tells of, as their report does; none = they had nothing new. */
export interface JobNews { keys: string[]; failed: boolean }

/** What a chat's sprout run has to tell. A drain's run is quiet only when every todo was, so a todo's own result counts first.
 * `wasQuiet` = this process saw that run end quiet; the saved history has only the last few, for after a restart. */
export async function jobNews(db: string, stateFile: string, jobId: string, wasQuiet: (runId: string) => boolean): Promise<JobNews | undefined> {
  const d = getDispatch(db, jobId);
  if (!d) return undefined;
  if (d.status === "interrupted") return { keys: [cutKey(d.routine)], failed: true };
  const failed = d.status === "failed";
  if (d.todoId !== undefined && d.status === "ok" && getTodo(db, d.todoId)?.resultSummary?.startsWith(NOTHING_NEW)) return { keys: [], failed };
  const quiet = new Set(Object.values(await loadRoutineStates(stateFile)).flatMap((s) => s.history.flatMap((r) => (r.quiet !== undefined && r.id !== undefined ? [r.id] : []))));
  const runs = d.runIds.filter((id) => !quiet.has(id) && !wasQuiet(id));
  if (d.runIds.length > 0 && runs.length === 0) return { keys: [], failed };
  const keys = [...runs.map(runKey), ...(d.todoId !== undefined ? [todoKey(d.todoId)] : [])];
  return { keys: keys.length > 0 ? keys : [`job:${jobId}`], failed };
}

export function createNotices(deps: NoticesDeps) {
  const { phones, view } = deps;
  const told = new Set<string>();
  const keep = (id: string): void => {
    told.add(id);
    if (told.size > TOLD_MAX) told.delete(told.values().next().value!);
  };
  /** Takes every key for `p`; false = each was taken before. */
  const claim = (keys: readonly string[], p: Phone): boolean => {
    let fresh = false;
    for (const k of keys) {
      const id = `${p.shellId} ${k}`;
      if (told.has(id)) continue;
      fresh = true;
      keep(id);
    }
    return fresh;
  };
  const send = (keys: readonly string[], to: (p: Phone) => boolean, payload: (p: Phone) => object, skip: (p: Phone) => boolean): void => {
    for (const p of phones.reachable()) {
      if (!to(p) || !claim(keys, p)) continue;
      phones.tell(p, payload(p), () => !skip(p)).catch((err: unknown) => console.error("bean: a push wasn't sent:", (err as Error).message));
    }
  };
  /** Telling the phones never breaks what it tells of. */
  const safely = (go: () => void): void => {
    try { go(); } catch (err) { console.error("bean: couldn't tell the phones:", err instanceof Error ? err.message : String(err)); }
  };
  const all = ({ keys, title, body, open, skip }: News): void => safely(() => {
    send(keys, () => true, (p) => ({ aps: { alert: { title: preview(title), body: preview(body) }, sound: "default" }, mac: p.mac, open }), skip);
  });

  /** Of one chat. Nobody hears of what is on some screen already. An off-the-record chat's own phone hears only that there is
   * something: no words, no ids. `needs` = the user has to act; `still` = it is still so. */
  const inChat = (chatId: string, n: { key: string[]; body: string; needs: boolean; itemId?: string; still?: (items: readonly ChatItem[]) => boolean }): void => safely(() => {
    const owner = deps.privateOwner(chatId);
    const chat = deps.chat(chatId);
    if (!chat) return;
    const skip = (): boolean => {
      const now = deps.chat(chatId);
      return !now || deps.privateOwner(chatId) !== owner || view.isViewingChat(chatId) || (now.items !== undefined && n.still?.(now.items) === false);
    };
    if (owner !== undefined) {
      const alert = { "loc-key": n.needs ? "BEAN_PRIVATE_NEED_YOU" : "BEAN_PRIVATE_FINISHED" };
      send(n.key, (p) => p.shellId === owner, (p) => ({ aps: { alert, sound: "default" }, mac: p.mac, open: { kind: "chat" } }), skip);
      return;
    }
    const at = n.itemId !== undefined ? { itemId: n.itemId } : {};
    all({ keys: n.key, title: chat.title, body: n.body, open: chatId === HOME_THREAD_ID ? { kind: "home", ...at } : { kind: "chat", id: chatId, ...at }, skip });
  });
  const inHome = (p: Phone): boolean => view.shellViewingHome(p.shellId);

  return {
    /** A post is in Home. `keys` = what it reports, when that is told elsewhere too. */
    homePosted: (p: HomePosted, keys = [p.runId !== undefined ? runKey(p.runId) : `post:${p.postId}`]): void =>
      all({ keys, title: p.title, body: p.preview, open: { kind: "home", itemId: p.postId }, skip: inHome }),
    /** A sprout's report, for its `notify` sink. */
    digest: ({ sprout, runId, at, digest, todoIds }: SproutDigest): void => all({
      keys: [runId !== undefined ? runKey(runId) : `ended:${sprout}:${at}`, ...todoIds.map(todoKey)], title: `Sprout: ${sprout}`, body: digest,
      open: runId !== undefined ? { kind: "report", id: runId } : { kind: "home" },
      skip: (p) => (runId !== undefined ? view.shellViewingReport(p.shellId, runId) : inHome(p)),
    }),
    /** A run ended with nothing new. */
    quiet: (runId: string): void => keep(quietMark(runId)),
    alarm: (sprout: string, error: string): void => all({
      keys: [`alarm:${sprout}:${Math.floor((deps.now ?? Date.now)() / ALARM_BUCKET_MS)}`], title: `Sprout: ${sprout}`, body: `Can't check for new items — ${error}`,
      open: { kind: "home" }, skip: inHome,
    }),
    /** Words of Bean's own that have no Home post (headless). */
    owner: (keys: string[], title: string, body: string): void => all({ keys, title, body, open: { kind: "home" }, skip: inHome }),

    turnOver: (chatId: string, { op, rowId, outcomeOf, added, res }: TurnOver): void => safely(() => {
      if (res?.stopped) return;
      // Only the card when it left one: the reply says what it is about.
      const card = added.findLast((it) => hasPendingCard([it]));
      if (card) {
        inChat(chatId, {
          key: [`card:${card.id}`], body: card.kind === "plan" ? "A plan is ready to review" : "Bean needs your OK", needs: true, itemId: card.id,
          still: (items) => items.some((it) => it.id === card.id && hasPendingCard([it])),
        });
        return;
      }
      if (outcomeOf !== undefined) { // never a word of the run's
        const failed = deps.chat(chatId)?.items?.some((it) => it.kind === "delegate" && it.taskId === outcomeOf && it.state === "failed") === true;
        void deps.job(outcomeOf, (runId) => told.has(quietMark(runId))).then((job = { keys: [rowId], failed }) => {
          if (job.keys.length > 0) inChat(chatId, { key: job.keys, body: job.failed ? "An agent failed" : "An agent finished", needs: false });
        }).catch((err: unknown) => console.error("bean: couldn't tell the phones how a run ended:", err instanceof Error ? err.message : String(err)));
        return;
      }
      const reply = added.find((it) => it.kind === "reply");
      const ok = res !== undefined && res.error === undefined;
      if (ok && !reply) return; // it started a run, or only did something: the chat says what
      const body = !ok ? "Bean couldn't finish a reply" : preview(res.reply) || "Sent an image";
      inChat(chatId, { key: [`turn:${op}`], body, needs: false, ...(ok && reply ? { itemId: reply.id } : {}) });
    }),
    /** An agent's turn ended and nothing goes on without the user. */
    agentWaits: (chatId: string, agent: LiveCli, turn: string): void =>
      inChat(chatId, { key: [`live:${turn}`], body: `${LIVE_AGENT_NAMES[agent]} is waiting for you`, needs: true }),
    /** A chat's plan moved. */
    plan: (chatId: string, e: PlanUpdate): void => safely(() => {
      const n = planNotice(e);
      if (!n) return;
      const waits = planNoticeOf(e.planId, e.steps, e) !== undefined;
      inChat(chatId, { key: [`plan:${n.key}`], body: n.body, needs: waits, ...(waits ? { still: (items) => { const now = latestPlanNotice(items); return now !== undefined && waitingNotice(now)?.key === n.key; } } : {}) });
    }),
  };
}
export type Notices = ReturnType<typeof createNotices>;

export const missedKey = (missed: readonly MissedSprout[]): string => `missed:${missed.map((m) => `${m.name}@${m.at}`).join(",")}`;
