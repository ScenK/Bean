import { randomUUID } from "node:crypto";
import {
  cancelReminder, describeRepeat, extractPageText, isValidRepeat, nextOccurrence, loadReminders, retrieveNoteTool, safeFetch, searchNotes, systemControlTool, updateReminders,
  type ActionTool, type ReminderRepeat,
} from "@bean/core";

const REPEAT_SUPPORTED = "supported: one fixed time a day (`time` \"HH:MM\"); `days` = \"daily\", a list of weekdays " +
  "(0–6, Sunday = 0) or { \"monthDay\": 1–31 }; optional `until` \"YYYY-MM-DD\" (inclusive, not before the first time). " +
  "Several times a day or every N hours/days/weeks are not supported — tell the user that instead of saving something close";
const REPEAT_KEYS = new Set(["time", "days", "until"]);

/** `set_reminder`. `allowRepeat` is true only on the owner's typed desktop turns (#1357): the shared
 * list in {@link buildActionTools} refuses `repeat`, and chat.ts swaps this one in for typed turns. */
export function setReminderTool(remindersFile: string, allowRepeat: boolean): ActionTool {
  return {
    spec: {
      name: "set_reminder",
      description:
        "Set a reminder for the user. It reaches them as a desktop notification and in their Discord/Teams DM with you. " +
        "For a one-off, give `at`. For a repeating request (\"every day\", \"each weekday\", \"every Monday\", " +
        "\"on the 1st of each month\", \"every day for 10 days\" → `until` = the 10th day), give `repeat` instead of `at`; " +
        "the first time is the next matching one. If the schedule doesn't fit `repeat`, tell the user what is supported.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "what to remind the user about" },
          at: { type: "string", description: "one-off: when to fire, as an ISO 8601 timestamp with timezone offset" },
          repeat: {
            type: "object",
            description: "repeating reminder, in the user's local time",
            properties: {
              time: { type: "string", description: "\"HH:MM\", 24-hour" },
              days: {
                description: "\"daily\"; or weekdays as numbers 0–6 (Sunday = 0), e.g. [1,2,3,4,5] for weekdays; or { \"monthDay\": N } for day N of each month (29–31 fall back to the month's last day)",
                anyOf: [
                  { type: "string", enum: ["daily"] },
                  { type: "array", items: { type: "integer" } },
                  { type: "object", properties: { monthDay: { type: "integer" } }, required: ["monthDay"] },
                ],
              },
              until: { type: "string", description: "optional last date, \"YYYY-MM-DD\", inclusive" },
            },
            required: ["time", "days"],
          },
        },
        required: ["text"],
      },
    },
    run: async (args, ctx) => {
      const { text, at, repeat } = (args ?? {}) as { text?: unknown; at?: unknown; repeat?: unknown };
      if (repeat !== undefined && repeat !== null) {
        if (!allowRepeat) return "error: a repeating reminder can only be set when the user asks for it in their own message; nothing was saved";
        if (typeof text !== "string" || !text) return "error: set_reminder needs `text`";
        if (!isValidRepeat(repeat) || !Object.keys(repeat).every((k) => REPEAT_KEYS.has(k))) {
          return `error: unsupported repeat, nothing was saved — ${REPEAT_SUPPORTED}`;
        }
        const r: ReminderRepeat = { time: repeat.time, days: repeat.days, ...(repeat.until === undefined ? {} : { until: repeat.until }) };
        const next = nextOccurrence(r, new Date());
        if (!next) return `error: the end date is before the first time, nothing was saved — ${REPEAT_SUPPORTED}`;
        if (ctx?.signal?.aborted) return "error: turn stopped";
        const id = randomUUID();
        await updateReminders(remindersFile, (all) => { all.push({ id, text, at: next.toISOString(), repeat: r }); });
        const day = next.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
        return `repeating reminder saved: ${describeRepeat(r)}, next ${day} (id ${id})`;
      }
      if (typeof text !== "string" || typeof at !== "string" || Number.isNaN(Date.parse(at))) {
        return "error: set_reminder needs { text, at } with `at` a valid ISO 8601 timestamp, or { text, repeat }";
      }
      await updateReminders(remindersFile, (all) => { all.push({ id: randomUUID(), text, at }); });
      return `reminder saved for ${at}`;
    },
  };
}

/** The action tools converse()'s tool loop runs for the desktop chat: reminders (fired by the
 * scheduler's reminder loop), note retrieval, `fetch_url`, and system control (gated per call on
 * the live Settings toggle, so flipping it needs no restart). Sprout chat steps get only
 * {@link routineTools}. */
export function buildActionTools(deps: { remindersFile: string; dbFile: string; systemControls: () => boolean }): ActionTool[] {
  return [
    setReminderTool(deps.remindersFile, false),
    {
      spec: {
        name: "list_reminders",
        description: "List the user's pending (not yet fired) reminders. A repeating one shows its `schedule`; its `at` is the next time.",
        parameters: { type: "object", properties: {} },
      },
      run: async () => {
        const pending = (await loadReminders(deps.remindersFile)).filter((r) => !r.firedAt)
          .map((r) => (r.repeat !== undefined && isValidRepeat(r.repeat) ? { ...r, schedule: describeRepeat(r.repeat) } : r));
        return pending.length === 0 ? "no pending reminders" : JSON.stringify(pending);
      },
    },
    retrieveNoteTool((q) => searchNotes(deps.dbFile, q)),
    {
      spec: {
        name: "fetch_url",
        description:
          "Fetch a web page and return its readable text. Use whenever you need the actual " +
          "content behind an http(s) URL (summarizing, explaining, extracting from a page).",
        parameters: {
          type: "object",
          properties: { url: { type: "string", description: "the http(s) URL to fetch" } },
          required: ["url"],
        },
      },
      run: async (args, ctx) => {
        const { url } = (args ?? {}) as { url?: unknown };
        let parsed: URL;
        try {
          parsed = new URL(typeof url === "string" ? url : "");
        } catch {
          return "error: fetch_url needs a valid absolute URL";
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return `error: only http(s) URLs can be fetched, got ${parsed.protocol}`;
        }
        try {
          // safeFetch refuses loopback/LAN/metadata addresses (also after redirects) and caps the body.
          const res = await safeFetch(parsed.toString(), { timeoutMs: 15_000, maxBytes: 5 * 1024 * 1024, signal: ctx?.signal });
          if (!res.ok) return `error: fetch failed with HTTP ${res.status}`;
          const text = extractPageText(res.body);
          return text || "error: page had no readable text";
        } catch (err) {
          return `error: fetch failed — ${err instanceof Error ? err.message : String(err)}`;
        }
      },
    },
    systemControlTool(deps.systemControls),
  ];
}

/** Sprout chat steps run unattended over untrusted content (pages, feeds, mail), so they get only
 * `fetch_url` (plus the routine host's own `save_note`) — reminders, note retrieval and system
 * control stay desktop-chat only (#1237). */
export function routineTools(actionTools: ActionTool[]): ActionTool[] {
  return actionTools.filter((t) => t.spec.name === "fetch_url");
}

/** The desktop's cancel_reminder (#1233): kept out of `buildActionTools` because routine chat steps
 * share that list and read untrusted pages — the chat handler offers it on typed owner turns only. */
export function cancelReminderTool(remindersFile: string): ActionTool {
  return {
    spec: {
      name: "cancel_reminder",
      description: "Cancel one of the user's pending reminders by id (from list_reminders). On a repeating reminder's id it stops the whole series.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "the reminder id" } },
        required: ["id"],
      },
    },
    run: async (args, ctx) => {
      const { id } = (args ?? {}) as { id?: unknown };
      if (typeof id !== "string" || !id) return "error: cancel_reminder needs { id }";
      if (ctx?.signal?.aborted) return "error: turn stopped";
      const res = await cancelReminder(remindersFile, id);
      return res.outcome === "cancelled" ? `reminder cancelled: ${res.text ?? id}` : "no such pending reminder (it may have already fired or been cancelled)";
    },
  };
}
