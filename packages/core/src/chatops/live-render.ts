import type { TurnSummary } from "../live-session.js";

/** Surface-agnostic "post or edit a plain text message". Chatops builds this on top of
 * BotEffects: post = postCard({content}), edit = updateCard(id, {content}). */
export interface LiveSessionSink {
  post: (text: string) => Promise<string>;
  edit: (id: string, text: string) => Promise<void>;
  /** Optional "typing…" ping. The renderer calls it when a turn begins and repeats it on an
   * interval until that turn completes — so the surface shows a live indicator during the
   * agent's think/stream gap. Surfaces that omit it simply get no indicator. */
  typing?: () => void;
  /** Upload a local file (an agent-generated image). Absent = the saved path is posted instead. */
  sendFile?: (path: string) => Promise<void>;
}

/** One image out, the same on every chatops path: an upload where the surface has one (Discord),
 * else the saved path as text (Teams — no file hosting, see project-image-support). */
export function deliverImage(
  out: { sendFile?: (path: string) => Promise<void>; post: (text: string) => Promise<unknown> }, path: string,
): Promise<unknown> {
  return out.sendFile ? out.sendFile(path) : out.post(`(image saved to ${path} — this surface can't display it)`);
}

export interface LiveRendererOptions {
  throttleMs?: number;
}

/** A live session's output in a chat surface: a throttled, edited-in-place message per agent
 * message / turn, rolled over at the surface's message cap, a typing indicator while a turn runs,
 * and each turn's images after its text. Owns no session — whoever holds the session feeds it. */
export interface LiveRenderer {
  /** A turn is in flight: light the typing indicator (no-op if already lit). */
  turnStart(): void;
  /** A raw output line (tail mode). */
  line(text: string): void;
  /** One agent message (prose mode): the previous unsealed message is final, this starts the next. */
  text(chunk: string): void;
  /** The turn ended: its footer seals the message; its images follow its text. */
  turn(summary: TurnSummary): void;
  /** Stops the ticks and typing, then delivers whatever is still unsent. Resolves false when
   * the surface kept rejecting the last output. */
  ended(): Promise<boolean>;
}

// Headroom under Discord's 2000-char message cap (embeds/formatting stay clear of the edge).
const MSG_LIMIT = 1900;
const DEFAULT_THROTTLE_MS = 1500;
// A surface typing indicator (Teams' lasts only a few seconds) needs re-pinging to stay lit
// across a long agent turn.
const TYPING_PING_MS = 4000;

interface RenderState {
  /** Current turn's text not yet finalized into a full message — the source of truth;
   * a failed post/edit just leaves it dirty for the next tick. */
  buf: string;
  msgId: string | undefined;
  /** The text last delivered to `msgId` — a seal or rollover whose text is unchanged skips its edit. */
  sent: string;
  dirty: boolean;
  rendering: boolean;
  /** The currently in-flight flush, if any — ended() awaits this before its own final flush so
   * an in-progress send isn't silently dropped by the rendering guard. */
  inFlight?: Promise<void>;
  /** Strictly increasing offsets into `buf`, each the end of a finished message: a completed turn
   * (pushed the moment the turn ends, so the next turn's output can never be edited into it), or
   * in prose mode the previous agent message when the next one arrives. Rebased by
   * consumePrefix whenever a delivered prefix leaves `buf`. */
  seals: number[];
  /** Agent-generated images of a completed or failed turn, keyed by that turn's seal (rebased with
   * the seals) — posted right after the turn's text, never before it. */
  turnImages: { seal: number; paths: string[] }[];
}

/** Drops a delivered `buf` prefix (plus the one separator newline after it) and rebases every
 * remaining seal by what was removed. Called only after the send succeeds — a failed send
 * leaves buf/seals untouched for the retry, and a delivered chunk is never resent. */
function consumePrefix(s: RenderState, n: number): string[] {
  const removed = s.buf[n] === "\n" ? n + 1 : n;
  s.buf = s.buf.slice(removed);
  s.seals = s.seals.filter((x) => x > n).map((x) => x - removed);
  // A turn's images are due once its sealed text has been delivered; taken out of state before the
  // upload, so a failed one is never retried into a duplicate.
  const due = s.turnImages.filter((t) => t.seal <= n).flatMap((t) => t.paths);
  s.turnImages = s.turnImages.filter((t) => t.seal > n).map((t) => ({ ...t, seal: t.seal - removed }));
  return due;
}

const pipeLed = (line: string): boolean => line.trimStart().startsWith("|");
const isDelimiterRow = (line: string): boolean =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").every((c) => /^\s*:?-+:?\s*$/.test(c));

/** Where a rollover at the newline `at` should cut instead: the newline before the table block
 * (consecutive `|`-led lines including a delimiter row) that `at` falls inside, so the table's
 * tail isn't stranded without its header. Unchanged when `at` isn't inside a table or the table
 * starts the message (nothing earlier to cut at). */
function rolloverCut(buf: string, at: number): number {
  if (buf[at] !== "\n") return at;
  const lines = buf.split("\n");
  let k = 0; // the line ending at `at`
  for (let off = 0; off + (lines[k] ?? "").length < at; k++) off += (lines[k] ?? "").length + 1;
  if (!pipeLed(lines[k] ?? "") || !pipeLed(lines[k + 1] ?? "")) return at;
  let first = k;
  while (first > 0 && pipeLed(lines[first - 1] ?? "")) first--;
  let last = k + 1;
  while (last + 1 < lines.length && pipeLed(lines[last + 1] ?? "")) last++;
  const head = lines.slice(0, first).join("\n");
  // A blank head would post an empty message (Discord rejects it): treat it as offset 0.
  return head.trim() && lines.slice(first, last + 1).some(isDelimiterRow) ? head.length : at;
}

function turnFooter(s: TurnSummary): string {
  if (s.failed !== undefined) return `— turn failed: ${s.failed}`;
  const parts: string[] = [];
  if (s.durationMs !== undefined) parts.push(`${(s.durationMs / 1000).toFixed(1)}s`);
  if (s.costUsd !== undefined) parts.push(`$${s.costUsd.toFixed(4)}`);
  return `— turn done${parts.length > 0 ? ` (${parts.join(", ")})` : ""}`;
}

export function createLiveRenderer(sink: LiveSessionSink, opts: LiveRendererOptions = {}): LiveRenderer {
  const s: RenderState = { buf: "", msgId: undefined, sent: "", dirty: false, rendering: false, seals: [], turnImages: [] };
  let typingTimer: ReturnType<typeof setInterval> | undefined;
  const timer = setInterval(() => void flush(), opts.throttleMs ?? DEFAULT_THROTTLE_MS);

  const append = (line: string): void => {
    s.buf += (s.buf ? "\n" : "") + line;
    s.dirty = true;
  };
  const stopTyping = (): void => {
    if (typingTimer) {
      clearInterval(typingTimer);
      typingTimer = undefined;
    }
  };

  // Each upload caught on its own: one failure (logged) never stops the rest or re-posts the text.
  async function sendImages(paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        await deliverImage(sink, p);
      } catch (err) {
        console.error(`[live] image upload failed (${p}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function flush(): Promise<void> {
    if (!s.dirty || s.rendering) return s.inFlight ?? Promise.resolve();
    s.rendering = true;
    s.dirty = false;
    const run = (async () => {
      try {
        // Every bound is re-read from s.buf/s.seals before each send. Output and seals can be
        // appended during any await, but only past the end — this flush is the one thing that
        // removes a prefix — so offsets taken before an await still hold after it.
        for (;;) {
          const end = s.seals[0] ?? s.buf.length;
          if (end > MSG_LIMIT) {
            // Rollover: send the head of the current message, the rest starts a new one.
            const cut = s.buf.lastIndexOf("\n", MSG_LIMIT);
            const at = cut > 0 ? rolloverCut(s.buf, cut) : MSG_LIMIT;
            const head = s.buf.slice(0, at);
            if (s.msgId === undefined) await sink.post(head);
            else if (head !== s.sent) await sink.edit(s.msgId, head);
            s.msgId = undefined;
            await sendImages(consumePrefix(s, at)); // none due: a rollover cuts before its seal
          } else if (s.seals.length > 0) {
            // A completed turn: deliver exactly its content as that message's final text.
            const text = s.buf.slice(0, end);
            if (s.msgId === undefined) {
              if (text) await sink.post(text);
            } else if (text !== s.sent) await sink.edit(s.msgId, text);
            s.msgId = undefined;
            await sendImages(consumePrefix(s, end));
          } else {
            // The turn still running: s.buf is the CURRENT message's full cumulative content,
            // resent whole every tick (post the first time, edit thereafter) — never trimmed here.
            const text = s.buf; // captured: output can append during the await
            if (text) {
              if (s.msgId !== undefined) await sink.edit(s.msgId, text);
              else s.msgId = await sink.post(text);
              s.sent = text;
            }
            break;
          }
        }
      } catch {
        // Rate limit or transient send failure: buffer is the source of truth — retry next tick.
        s.dirty = true;
      } finally {
        s.rendering = false;
      }
    })();
    s.inFlight = run;
    return run;
  }

  // The ticks are already stopped by the time ended() calls this — there's no later tick left
  // to retry a transient send failure on, so this is the only remaining chance to deliver the
  // session's last output. Retries a bounded number of times rather than indefinitely: a
  // genuinely broken sink (revoked token, deleted channel) must not hang teardown forever.
  async function finalFlush(attempts = 5, delayMs = 500): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      await flush();
      if (!s.dirty) return true;
      if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return false;
  }

  return {
    // Lit while a turn runs until turn() or ended() clears it.
    turnStart() {
      if (!sink.typing || typingTimer) return;
      sink.typing();
      typingTimer = setInterval(() => sink.typing?.(), TYPING_PING_MS);
    },
    line: append,
    text(chunk) {
      // One bubble per agent message: the previous message (if any is still unsealed) is final.
      if (s.buf.length > (s.seals[s.seals.length - 1] ?? 0)) s.seals.push(s.buf.length);
      append(chunk);
    },
    turn(summary) {
      stopTyping();
      append(turnFooter(summary));
      s.seals.push(s.buf.length);
      if (summary.images?.length) s.turnImages.push({ seal: s.buf.length, paths: summary.images });
    },
    ended() {
      clearInterval(timer);
      stopTyping();
      // Wait for any flush already in flight before the final flush — otherwise flush's own
      // rendering guard makes this a no-op and content buffered during that window is lost.
      return (s.inFlight ?? Promise.resolve()).then(() => {
        if (s.buf) s.dirty = true; // force a final flush of anything still unsent
        return finalFlush();
      });
    },
  };
}
