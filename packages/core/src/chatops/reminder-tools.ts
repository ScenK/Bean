import { randomUUID } from "node:crypto";
import type { ActionTool } from "../converse.js";
import {
  cancelReminder, describeRepeat, isReminderPaused, isValidRepeat, loadReminders, readRepeat, reminderTimeLabel, repeatSavedLine,
  REPEAT_HINT, REPEAT_PARAMETER, shiftReminder, updateReminders,
  type Reminder, type ReminderShift, type ReminderShiftResult, type ReminderTarget,
} from "../reminders.js";
import { resumeOnProblem } from "../sprout-switch.js";

export interface ReminderToolDeps {
  file: string;
  /** From the authenticated ingress, never the model: absent = the owner's own DM, which is the owner's
   * main channel (desktop + every owner DM); else a member's Discord DM → the speaker, or this conversation. */
  target?: ReminderTarget;
  /** The speaker's platform id. */
  setBy: string;
  /** The owner lists and cancels anyone's; everyone else only their own. */
  isOwner: boolean;
  /** From the authenticated ingress: a 1:1 DM, and this conversation's id. Outside a DM,
   * listing (and the cancel echo) is limited to this conversation's reminders. */
  direct: boolean;
  conversationId: string;
}

// Teams thread ids carry a `;messageid=…` suffix: sibling threads of one channel share a base.
const bareId = (id: string): string => id.split(";")[0] ?? id;

/** Whether `target` delivers into this conversation (same transport, same bare channel id). */
export function reminderInConversation(target: unknown, transport: string, conversationId: string): boolean {
  const t = target as Record<string, unknown> | null | undefined;
  return t?.transport === transport && typeof t.channelId === "string" && bareId(t.channelId) === bareId(conversationId);
}

/** Bean's history line for a reminder this turn set — a series records its schedule, like Home's. */
export const reminderSetLine = (r: Reminder): string =>
  r.repeat ? `[repeating reminder set, ${describeRepeat(r.repeat)}: ${r.text}]` : `[reminder set for ${r.at}: ${r.text}]`;

const REPEAT_REFUSED = "error: a repeating reminder can only be set by the owner in their own DM with Bean (Discord DM or Teams 1:1); " +
  "nothing was saved — tell the user, and offer a one-off reminder instead";

/** pause_reminder's args as a shift, exactly one action, or the refusal. */
function readShift(args: Record<string, unknown>, now: Date): ReminderShift | { error: string } {
  const actions = Object.keys(args).filter((k) => k !== "id" && args[k] !== undefined);
  const { skipDate, resumeOn, resume } = args;
  if (actions.length === 1) {
    if (typeof skipDate === "string") return { kind: "skip", date: skipDate };
    if (resume === true) return { kind: "resume" };
    if (resumeOn !== undefined) {
      const problem = resumeOnProblem(resumeOn, now);
      return problem ? { error: `error: ${problem}; nothing changed` } : { kind: "pause", until: resumeOn as string };
    }
  }
  return { error: "error: pause_reminder needs { id } and exactly one of skipDate, resumeOn or resume: true; nothing changed" };
}

/** The tool's answer, and the history line when something changed. */
function shiftReply(kind: ReminderShift["kind"], res: ReminderShiftResult): { reply: string; line?: string } {
  if (!("at" in res)) {
    return { reply: res.outcome === "missing"
      ? "nothing changed: no such pending reminder of the owner's (it may have already fired or been cancelled)"
      : "nothing changed: that reminder doesn't repeat, so it can't be skipped, paused or resumed" };
  }
  const { text } = res;
  const next = reminderTimeLabel(res.at);
  switch (res.outcome) {
    case "skipped": {
      const day = reminderTimeLabel(res.skipped);
      return { reply: `skipped ${day}; next time is ${next}: ${text}`, line: `[repeating reminder skipped for ${day.slice(0, day.lastIndexOf(","))}, next ${next}: ${text}]` };
    }
    case "paused":
    case "resumed":
      return { reply: `${res.outcome}; next time is ${next}: ${text}`, line: `[repeating reminder ${res.outcome}, next ${next}: ${text}]` };
    case "due": return { reply: `nothing changed: it was due ${next} and is about to go off; try again after it fires: ${text}` };
    case "moved": return { reply: `nothing changed: the next time is ${next}, and only the next one can be skipped: ${text}` };
    case "ends": return { reply: `nothing changed: that leaves no time before the series' end date; the next time is still ${next}. The user can stop the whole series instead: ${text}` };
    case "unchanged": return { reply: `nothing changed: ${kind === "resume" ? "it isn't paused" : "nothing falls before that day"}; the next time is still ${next}: ${text}` };
  }
}

/** pause_reminder (#1630): the owner's own typed turns only, in Home and their 1:1 DMs, never a task chat,
 * a channel, a member, a loopback or a routine step. `record` gets one history line per change, none on a refusal. */
export function pauseReminderTool(file: string, record: (line: string) => void): ActionTool {
  return {
    spec: {
      name: "pause_reminder",
      description: "Skip a repeating reminder's next time, pause it until a day, or resume it, by id (from list_reminders). " +
        "Pass exactly one of skipDate, resumeOn or resume. The schedule carries on by itself afterwards. " +
        "Only the next time can be skipped. To end the series for good, use cancel_reminder.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "the repeating reminder's id" },
          skipDate: { type: "string", description: "skip its next time: the day the user meant, YYYY-MM-DD — their day, even if the next time is another one" },
          resumeOn: { type: "string", description: "pause it: the day it picks up again, YYYY-MM-DD, after today and at most a year out — only a day the user named" },
          resume: { type: "boolean", description: "true = undo a skip or pause now" },
        },
        required: ["id"],
      },
    },
    run: async (args, ctx) => {
      const given = (args ?? {}) as Record<string, unknown>;
      if (typeof given.id !== "string" || !given.id) return "error: pause_reminder needs { id }; nothing changed";
      const shift = readShift(given, new Date());
      if ("error" in shift) return shift.error;
      if (ctx?.signal?.aborted) return "error: turn stopped";
      const { reply, line } = shiftReply(shift.kind, await shiftReminder(file, given.id, shift, undefined, ctx?.signal));
      if (line) record(line);
      return reply;
    },
  };
}

/** Per-turn chatops set_reminder / list_reminders / cancel_reminder, plus pause_reminder in the owner's
 * own DM (`shifted` = its history lines). `set` collects what this
 * turn saved so the surface can post a receipt with a Cancel (a series: Stop repeating) button.
 * A series (`repeat`, #1358) only in the owner's own DM — the owner's main channel, like Home; the
 * tools exist only on a real message's turn (outcome and internal turns get none). */
export function makeReminderTools(deps: ReminderToolDeps): { tools: ActionTool[]; set: Reminder[]; shifted: string[] } {
  const set: Reminder[] = [];
  const shifted: string[] = [];
  const mine = (r: Reminder): boolean => deps.isOwner || r.setBy === deps.setBy;
  const ownerDm = deps.target === undefined && deps.isOwner && deps.direct;
  const here = (target: unknown): boolean =>
    deps.direct || (deps.target !== undefined && reminderInConversation(target, deps.target.transport, deps.conversationId));
  const tools: ActionTool[] = [
    {
      spec: {
        name: "set_reminder",
        description: (deps.target === undefined
          ? "Set a reminder. It reaches the user on the desktop and in every DM they have with you. "
          : "Set a reminder. It is delivered where it was asked for: " +
            "this conversation (DM, group chat or channel thread). Repeating reminders only work in the owner's own DM with you. ") + REPEAT_HINT,
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "what to remind about" },
            at: { type: "string", description: "one-off: when to fire, as an ISO 8601 timestamp with timezone offset" },
            repeat: REPEAT_PARAMETER,
          },
          required: ["text"],
        },
      },
      run: async (args, ctx) => {
        const { text, at, repeat } = (args ?? {}) as { text?: unknown; at?: unknown; repeat?: unknown };
        if (repeat !== undefined && repeat !== null) {
          if (!ownerDm) return REPEAT_REFUSED;
          if (typeof text !== "string" || !text.trim()) return "error: set_reminder needs `text`";
          const read = readRepeat(repeat, new Date());
          if ("error" in read) return read.error;
          if (ctx?.signal?.aborted) return "error: turn stopped";
          const r: Reminder = { id: randomUUID(), text: text.trim().slice(0, 1000), at: read.next.toISOString(), setBy: deps.setBy, repeat: read.repeat };
          await updateReminders(deps.file, (all) => { all.push(r); });
          set.push(r);
          return repeatSavedLine(read.repeat, read.next, r.id);
        }
        if (typeof text !== "string" || !text.trim() || typeof at !== "string" || Number.isNaN(Date.parse(at))) {
          return "error: set_reminder needs { text, at } with `at` a valid ISO 8601 timestamp, or { text, repeat }";
        }
        const r: Reminder = { id: randomUUID(), text: text.trim().slice(0, 1000), at, ...(deps.target ? { target: deps.target } : {}), setBy: deps.setBy };
        await updateReminders(deps.file, (all) => { all.push(r); });
        set.push(r);
        return `reminder saved for ${at} (id ${r.id})`;
      },
    },
    {
      spec: {
        name: "list_reminders",
        description: "List the speaker's pending (not yet fired) reminders; in a channel, only this channel's reminders. " +
          "A repeating one shows its `schedule`; its `at` is the next time; `paused` = skipped or paused until then.",
        parameters: { type: "object", properties: {} },
      },
      run: async () => {
        const now = new Date();
        const pending = (await loadReminders(deps.file)).filter((r) => !r.firedAt && mine(r) && here(r.target)).map((r) => ({
          id: r.id, text: r.text, at: r.at,
          ...(isValidRepeat(r.repeat) ? { schedule: describeRepeat(r.repeat) } : {}),
          ...(isReminderPaused(r, now) ? { paused: true } : {}),
        }));
        return pending.length === 0 ? "no pending reminders" : JSON.stringify(pending);
      },
    },
    {
      spec: {
        name: "cancel_reminder",
        description: "Cancel one pending reminder by id (from list_reminders). On a repeating reminder's id it stops the whole series.",
        parameters: {
          type: "object",
          properties: { id: { type: "string", description: "the reminder id" } },
          required: ["id"],
        },
      },
      run: async (args) => {
        const { id } = (args ?? {}) as { id?: unknown };
        if (typeof id !== "string" || !id) return "error: cancel_reminder needs { id }";
        const res = await cancelReminder(deps.file, id, deps.isOwner ? undefined : deps.setBy);
        if (res.outcome === "cancelled") return here(res.target) ? `cancelled: ${res.text ?? id}` : "Reminder cancelled.";
        return res.outcome === "forbidden" ? "error: that reminder was set by someone else" : "no such pending reminder";
      },
    },
    ...(ownerDm ? [pauseReminderTool(deps.file, (line) => shifted.push(line))] : []),
  ];
  return { tools, set, shifted };
}
