import {
  channelScopeIds, destinationLabel, listDestinations, makeChannelProjects, resolveChannelProjects,
  type ChatopsSurface, type Destination, type Project,
} from "@bean/core";

// Settings → ChatOps → channel projects (#1255): which registered projects each Discord/Teams
// channel exposes to its admins. The grant rules live in core's chatops/channel-projects.ts; this
// lists the channel scopes the owner can pick from and validates what a shell sends (local IPC
// and REMOTE_OPS alike). Bots read the grants from bean.db per turn, so a write is live at once.

/** One channel scope (channel / group chat, never a thread or DM). Names are untrusted display data. */
export interface ChannelScopeView {
  surface: ChatopsSurface;
  scopeId: string;
  /** Alias or platform name; the bare id when the channel was never recorded as a destination. */
  label: string;
  /** "Discord · Guild · channel". */
  detail: string;
  /** The granted projects' registry paths (a grant whose project left the registry is not shown). */
  projectPaths: string[];
}

export interface ChannelProjectHandlerDeps {
  dbFile: string;
  loadProjects: () => Promise<Project[]>;
}

const PLATFORM: Record<ChatopsSurface, string> = { discord: "Discord", teams: "Teams" };
const KIND: Record<Destination["kind"], string> = { channel: "channel", thread: "thread", group: "group chat", meeting: "meeting chat", dm: "DM" };
/** Threads share their parent channel's scope (not stored on the row); DMs have no channel scope. */
const isScope = (r: Destination): boolean => r.kind !== "thread" && r.kind !== "dm";

export function buildChannelProjectHandlers(deps: ChannelProjectHandlerDeps) {
  const grants = { discord: makeChannelProjects(deps.dbFile, "discord"), teams: makeChannelProjects(deps.dbFile, "teams") };
  const scopes = (): Omit<ChannelScopeView, "projectPaths">[] => {
    const rows = listDestinations(deps.dbFile);
    const out = rows.filter(isScope).map((r) => ({
      surface: r.surface, scopeId: r.conversationId,
      label: destinationLabel(r, rows) ?? r.platformName ?? r.conversationId,
      detail: [PLATFORM[r.surface], r.parentName, KIND[r.kind]].filter(Boolean).join(" · "),
    }));
    for (const s of channelScopeIds(deps.dbFile)) {
      if (!out.some((o) => o.surface === s.surface && o.scopeId === s.scopeId)) {
        out.push({ ...s, label: s.scopeId, detail: PLATFORM[s.surface] });
      }
    }
    return out;
  };
  const list = async (): Promise<ChannelScopeView[]> => {
    const registry = await deps.loadProjects();
    return scopes().map((s) => ({
      ...s, projectPaths: resolveChannelProjects(grants[s.surface].list(s.scopeId), registry).map((p) => p.path),
    }));
  };
  return {
    list,
    /** Replaces one scope's grants with exactly `projectPaths` (registry paths; `[]` clears them). */
    set: async (surface: unknown, scopeId: unknown, projectPaths: unknown): Promise<ChannelScopeView[]> => {
      if ((surface !== "discord" && surface !== "teams") || typeof scopeId !== "string" || !scopeId ||
        !Array.isArray(projectPaths) || !projectPaths.every((p) => typeof p === "string")) {
        throw new Error("malformed channel projects");
      }
      if (!scopes().some((s) => s.surface === surface && s.scopeId === scopeId)) throw new Error("That channel isn't known.");
      const registry = new Set((await deps.loadProjects()).map((p) => p.path));
      const paths = [...new Set(projectPaths as string[])];
      if (!paths.every((p) => registry.has(p))) throw new Error("That project isn't registered any more — reopen Settings.");
      grants[surface].set(scopeId, paths);
      return list();
    },
  };
}
