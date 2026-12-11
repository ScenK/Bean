import { randomUUID } from "node:crypto";
import type { ActionTool } from "../converse.js";
import {
  cancelReminder, describeRepeat, isValidRepeat, loadReminders, readRepeat, repeatSavedLine, REPEAT_HINT, REPEAT_PARAMETER, updateReminders,
  type Reminder, type ReminderTarget,
} from "../reminders.js";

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

/** Per-turn chatops set_reminder / list_reminders / cancel_reminder. `set` collects what this
 * turn saved so the surface can post a receipt with a Cancel (a series: Stop repeating) button.
 * A series (`repeat`, #1358) only in the owner's own DM — the owner's main channel, like Home; the
 * tools exist only on a real message's turn (outcome and internal turns get none). */
export function makeReminderTools(deps: ReminderToolDeps): { tools: ActionTool[]; set: Reminder[] } {
  const set: Reminder[] = [];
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
          "A repeating one shows its `schedule`; its `at` is the next time.",
        parameters: { type: "object", properties: {} },
      },
      run: async () => {
        const pending = (await loadReminders(deps.file)).filter((r) => !r.firedAt && mine(r) && here(r.target))
          .map(({ id, text, at, repeat }) => ({ id, text, at, ...(isValidRepeat(repeat) ? { schedule: describeRepeat(repeat) } : {}) }));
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
  ];
  return { tools, set };
}
