import { randomUUID } from "node:crypto";
import type { ChatTurn, ConverseDeps } from "../converse.js";
import type { Project } from "../types.js";
import { OWNER_SUBJECT, type Memory } from "../memory/memory.js";
import type { RecallScope } from "../memory/store.js";
import { extractMemories, isCitable } from "../memory/extract.js";
import { EPISODE_FORCE_MS, EPISODE_LULL_MS } from "./ambient-capture.js";

/** One DM turn for the speaker's episode buffer. A citable turn (`source: "typed"`) is the
 * speaker's own typed words; anything else (Bean's reply, an agent's result, a `[reminder set …]`
 * line, an explicit remember/forget turn) rides as context the model can read but not cite. */
export interface DmEpisodeTurn {
  conversationId: string;
  speakerId: string;
  /** The owner's own DM: categorized, recalled across every owner id, saved as `OWNER_SUBJECT`. */
  owner: boolean;
  /** The ids whose private rows dedupe against (the owner's every id; a member's own). */
  recall: string | string[];
  turns: ChatTurn[];
}

export interface DmEpisodeDeps {
  chat: ConverseDeps["chat"];
  model: string;
  loadMemories: (subject: string | string[], scope: RecallScope) => Promise<Memory[]>;
  appendMemories: (additions: Memory[]) => Promise<void>;
  loadProjects: () => Promise<Project[]>;
  /** Config `autoMemory`, re-read before the model call and before the insert. Absent = off. */
  autoMemoryEnabled?: () => Promise<boolean>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
  onError?: (err: unknown) => void;
  /** An episode saved rows (the bot checks dream). */
  onSaved?: () => void;
}

export interface DmEpisodes {
  add(turn: DmEpisodeTurn): void;
  /** `speakerId` just deleted rows with these texts: their buffered episodes show them as already
   * known, and an episode already detached for writing is dropped — it can't be told in time.
   * `OWNER_SUBJECT` reaches every owner episode (a row the owner saved on another surface). */
  forgot(speakerId: string, texts: string[]): void;
  /** `/new` here: every pending episode in the conversation is written now (in the background),
   * and its lines stop riding as a later episode's context. */
  end(conversationId: string): void;
}

const MAX_TURNS = 200;
const MAX_TURN_CHARS = 2000;
/** Earlier lines shown as context: the last few, from the hour before an episode. */
const CONTEXT_LINES = 10;
const CONTEXT_MS = 60 * 60_000;

/** Silent DM auto-capture (#1213): each (conversation, speaker) buffers its turns and writes one
 * episode after 10 min of silence or 60 min at most, or at `/new` — the same lull as channel
 * capture, private to the speaker, with no receipt. Episodes are written one at a time, so each
 * sees what the last one saved. In-process: a restart inside the lull loses that episode. */
export function makeDmEpisodes(deps: DmEpisodeDeps): DmEpisodes {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
  type Line = { at: number; turn: ChatTurn };
  type Pending = Omit<DmEpisodeTurn, "turns"> & { lines: Line[]; forgotten: string[]; firstAt: number; stop: () => void; dropped?: boolean };
  // ponytail: one entry per DM ever seen, ≤10 lines each; prune if that ever matters.
  const recent = new Map<string, Line[]>();
  const pending = new Map<string, Pending>();
  // Detached for writing, not yet written: a forget drops them (#1213 review).
  const detached = new Set<Pending>();
  let chain: Promise<void> = Promise.resolve();
  const keyOf = (conversationId: string, speakerId: string): string => `${conversationId}\n${speakerId}`;

  async function write(p: Pending, earlier: Line[]): Promise<void> {
    if (p.dropped || !p.lines.some((l) => isCitable(l.turn)) || !(await deps.autoMemoryEnabled?.())) return;
    // Earlier lines were reviewed before: context only, never citable again.
    const transcript = [...earlier.map((l): ChatTurn => ({ role: l.turn.role, content: l.turn.content })), ...p.lines.map((l) => l.turn)];
    const [existing, projects] = await Promise.all([deps.loadMemories(p.recall, { allSources: p.owner }), deps.loadProjects()]);
    const known = [...new Set(p.forgotten)].map((text): Memory => ({ id: "", text, createdAt: "" }));
    const { candidates, rejected, failed } = await extractMemories(
      transcript, [...existing, ...known], projects, { chat: deps.chat, model: deps.model },
      { categorize: p.owner, member: !p.owner, now: new Date(now()) },
    );
    // Counts only — a rejected candidate's text may be exactly what validation refused to keep.
    if (rejected > 0) console.warn(`[memory] DM capture rejected ${rejected} candidate(s)`);
    if (failed) throw new Error("extraction model call failed");
    // Re-checked right before the insert: autoMemory switched off, or a forget, during the call wins.
    if (candidates.length === 0 || !(await deps.autoMemoryEnabled?.()) || p.dropped) return;
    const at = new Date(now()).toISOString();
    await deps.appendMemories(candidates.map((c): Memory => ({
      id: randomUUID(), text: c.text, projectPath: c.projectPath, createdAt: at, subjectId: p.owner ? OWNER_SUBJECT : p.speakerId,
      ...(p.owner && c.category ? { category: c.category } : {}),
      ...(c.kind ? { kind: c.kind } : {}), ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}), ...(c.evidence ? { evidence: c.evidence } : {}),
    })));
    deps.onSaved?.();
  }

  // Detached synchronously (a later turn starts a new episode), then written on the chain.
  function fire(key: string): void {
    const p = pending.get(key);
    if (!p) return;
    p.stop();
    pending.delete(key);
    const before = recent.get(key) ?? [];
    recent.set(key, [...before, ...p.lines].slice(-CONTEXT_LINES));
    const earlier = before.filter((l) => l.at >= p.firstAt - CONTEXT_MS);
    detached.add(p);
    chain = chain.then(() => write(p, earlier)).catch((err: unknown) => deps.onError?.(err)).finally(() => { detached.delete(p); });
  }

  return {
    add(t) {
      const key = keyOf(t.conversationId, t.speakerId);
      const at = now();
      const prev = pending.get(key);
      prev?.stop();
      const lines = [...(prev?.lines ?? [])];
      for (const turn of t.turns) {
        // A live session's last result rides again with each steer until the agent answers anew.
        if (turn.role === "assistant" && lines.findLast((l) => l.turn.role === "assistant")?.turn.content === turn.content) continue;
        lines.push({ at, turn: { ...turn, content: turn.content.slice(0, MAX_TURN_CHARS) } });
      }
      const p: Pending = {
        conversationId: t.conversationId, speakerId: t.speakerId, owner: t.owner, recall: t.recall,
        lines: lines.slice(-MAX_TURNS), forgotten: prev?.forgotten ?? [],
        firstAt: prev?.firstAt ?? at, stop: () => {},
      };
      pending.set(key, p);
      p.stop = setTimer(() => fire(key), Math.max(0, Math.min(EPISODE_LULL_MS, p.firstAt + EPISODE_FORCE_MS - at)));
    },
    forgot(speakerId, texts) {
      const hit = (p: Pending): boolean => p.speakerId === speakerId || (speakerId === OWNER_SUBJECT && p.owner);
      for (const p of detached) if (hit(p)) p.dropped = true;
      for (const p of pending.values()) if (hit(p)) p.forgotten.push(...texts);
    },
    end(conversationId) {
      const mine = (key: string): boolean => key.startsWith(`${conversationId}\n`);
      for (const key of [...pending.keys()].filter(mine)) fire(key);
      for (const key of [...recent.keys()].filter(mine)) recent.delete(key);
    },
  };
}
