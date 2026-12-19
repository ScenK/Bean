import type { RoutineChatopsSink, RoutineSinks } from "@bean/core";
import type { SinkRecipients } from "@bean/host";

const LABEL = { discord: "Discord", teams: "Teams" } as const;
const ROOM = { discord: "channel", teams: "conversation" } as const;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** No channel, user or destination name: the retired DM-to-you sink (#1221) — shown for removal. */
export const isDmSink = (c: RoutineChatopsSink): boolean => c.channel === undefined && c.user === undefined && c.alias === undefined;

/** Save-time cleanup of the chat sinks: trim ids, drop blank channel rows and exact duplicates
 * (same transport + target, a destination name included — a duplicate would double-post). A legacy
 * `home` or DM-to-you sink is kept: the owner removes it in the editor, never silently (#1221).
 * No chat sink left → the only-on-problems and verbatim rules have nothing to govern, so they go too. */
export function cleanChatSinks(sinks: RoutineSinks): RoutineSinks {
  const seen = new Set<string>();
  const chatops: RoutineChatopsSink[] = [];
  for (const c of sinks.chatops ?? []) {
    const entry = c.channel !== undefined && c.channel !== c.channel.trim() ? { ...c, channel: c.channel.trim() } : c;
    if (entry.channel === "") continue;
    const key = JSON.stringify([entry.transport, entry.channel ?? null, entry.user ?? null, entry.alias ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    chatops.push(entry);
  }
  if (chatops.length > 0) return { ...sinks, chatops };
  const { chatops: _c, chatopsOnlyOnProblems: _q, chatopsVerbatim: _v, ...rest } = sinks;
  return rest;
}

/** Footer wording: each destination once, e.g. "2 Teams conversations, 1 Discord member DM". Blank
 * channel rows (dropped on save) and retired DM-to-you rows (they don't deliver) aren't counted. */
export function chatTargets(chatops: RoutineChatopsSink[] | undefined): string[] {
  const out: string[] = [];
  for (const t of ["discord", "teams"] as const) {
    const mine = (chatops ?? []).filter((c) => c.transport === t);
    const rooms = new Set(mine.flatMap((c) => (c.alias !== undefined ? [`alias:${c.alias}`] : c.channel?.trim() ? [c.channel.trim()] : []))).size;
    if (rooms > 0) out.push(plural(rooms, `${LABEL[t]} ${ROOM[t]}`));
    const users = new Set(mine.flatMap((c) => (c.user ? [c.user] : []))).size;
    if (users > 0) out.push(plural(users, `${LABEL[t]} member DM`));
  }
  return out;
}

/** Why the owner's DM on that bot can't be reached, from routinesSinkRecipients (counts, never
 * names — the desktop app can't look up who those ids are); undefined = reachable. */
export function dmProblem(transport: "discord" | "teams", recipients: SinkRecipients): string | undefined {
  const n = recipients[transport];
  if (n === undefined) return transport === "discord" ? "discord.json isn't set up" : "no Teams chats known yet";
  if (n === 0) return transport === "discord" ? "no ownerId in discord.json" : "no ownerId in teams.json, or you haven't DMed the bot yet";
  return undefined;
}

/** Whether the core raises a desktop notification on this machine: a local one does; a headless one (or an
 * older remote whose handshake doesn't say) can't (#1536). */
export const canDesktopNotify = (caps: { desktopNotify: boolean | undefined; host: string | undefined }): boolean =>
  caps.desktopNotify ?? caps.host === undefined;

/** The builder review's destination list — "for you" first, then every chat entry (not just the
 * first per transport). */
export function destinations(sinks: RoutineSinks, feedBrain = false, beanName = "Bean", desktopNotify = true): { on: string[]; off: string[] } {
  const on: string[] = [];
  const off: string[] = [];
  if (feedBrain) on.push(`${beanName} watches what this finds — Seeds & check-ins`);
  if (sinks.note) on.push("Saved as a note on your Daily Dashboard"); else off.push("no note");
  // A headless core can't raise one (#1536): a saved one is named as unreachable, an absent one not offered.
  if (sinks.notify) on.push(desktopNotify ? "Desktop notification" : "Desktop notification — this core can't raise one; uncheck it in the editor");
  else if (desktopNotify) off.push("no desktop notification");
  for (const transport of ["discord", "teams"] as const) {
    const label = LABEL[transport];
    const entries = (sinks.chatops ?? []).filter((c) => c.transport === transport);
    if (entries.length === 0) { off.push(`no ${label}`); continue; }
    for (const sink of entries) {
      if (sink.alias !== undefined) on.push(`${label} ${ROOM[transport]} "${sink.alias}"`);
      else if (sink.channel) on.push(`${label} ${ROOM[transport]} ${sink.channel}`);
      else if (sink.user) on.push(`${label} member DM (${sink.user})`);
    }
  }
  return { on, off };
}
