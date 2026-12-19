import {
  chatRoutineProblem, draftNames, draftReplaces, hasEnded, homeDestination, routineDraftCard,
  type CliModels, type HomeDms, type Proactivity, type Destination, type DraftReplaces, type ProposedRoutine, type Routine, type RoutineAuthoring, type RoutineDraftCard,
} from "@bean/core";
import type { ClientId } from "./shell-ops.js";

// propose_routine on the desktop (#982): the card is the owner's one-tap confirm of a sprout Bean
// drafted. The host keeps each draft (as checked when the card was built) and the saved definition
// it would replace; the renderer hands back only the card id, so it can't change what gets saved.

export type RoutineDraftResult = { ok: true; name: string } | { ok: false; error: string };

/** Who gets propose_routine (#1539): local windows, and a remote shell that announced it renders the card —
 * an older v9 shell would show nothing to Save. */
export const canSaveDrafts = (
  attachments: { isClient: (c: ClientId) => boolean; hasFeature: (c: ClientId, f: "routineDrafts") => boolean }, clientId: ClientId,
): boolean => !attachments.isClient(clientId) || attachments.hasFeature(clientId, "routineDrafts");

export interface RoutineDraftDeps {
  loadRoutines: () => Promise<Routine[]>;
  /** The Sprouts panel's save (`buildRoutineHandlers().save`): the lane, restore and rebase. */
  save: (routine: Routine) => Promise<void>;
  /** Seeds a saved watch from now and turns it on with `until` (null = none) committed alongside
   * (the scheduler's `enableWatch`). */
  enableWatch: (name: string, until: string | null) => Promise<unknown>;
  cliModels: () => CliModels[];
  destinations: () => Destination[];
  newId: () => string;
  /** The persona's name: a Home sink reads "Your chat with <name>" on the card (#1001). */
  personaName?: () => string;
  /** The owner DMs a Home post is copied to, named on the card too (#1069). */
  homeDms?: () => Promise<HomeDms>;
  /** This core raises desktop notifications (absent headless): the tool offers `sinks.notify` (#1222). */
  notify?: boolean;
  /** Settings' proactivity, read per card: a feedBrain draft says when check-ins are off (#1222). */
  proactivity?: () => Proactivity;
  now?: () => Date;
}

/** `prior` = the replaced sprout's definition when the card was built: Save refuses once it changed.
 * `owner` = the chat (mount key) whose turn built the card: only it may Save, and its release drops the card. */
interface PendingDraft { routine: Routine; replaces: DraftReplaces | undefined; prior: string | undefined; owner: string; problem?: string }

const snapshot = (name: string, routines: Routine[]): string | undefined => {
  const r = routines.find((x) => x.name === name);
  return r === undefined ? undefined : JSON.stringify(r);
};

/** Unconfirmed cards kept here; the oldest is dropped past this (its Save then says so). */
const PENDING_DRAFTS_MAX = 20;

const EXPIRED = "This draft has expired — ask me again.";

export function buildRoutineDraftHandlers(deps: RoutineDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const pending = new Map<string, PendingDraft>();
  const problemOf = (routine: unknown): string | null =>
    chatRoutineProblem(routine, "desktop", [], deps.cliModels(), undefined, deps.destinations());
  /** Only an exact name replaces: another sprout differing only in case would share its file. */
  const clash = (name: string, routines: Routine[]): string | undefined =>
    routines.find((r) => r.name !== name && r.name.toLowerCase() === name.toLowerCase())?.name;
  return {
    /** converse()'s propose_routine input for a local chat: every name, sorted, for the tool text. */
    authoring: (routines: Routine[]): RoutineAuthoring => {
      const names = draftNames(routines, now());
      return {
        transport: "desktop", existing: names.existing, listed: { live: names.live, archived: names.archived },
        recipients: [], cliModels: deps.cliModels(), destinations: deps.destinations(),
        ...(deps.notify ? { notify: true } : {}),
      };
    },
    /** Builds the card and keeps the draft for its Save. */
    propose: async (proposal: ProposedRoutine, owner: string): Promise<RoutineDraftCard> => {
      const routines = await deps.loadRoutines();
      const name = String(proposal.routine.name);
      const other = proposal.problem ? undefined : clash(name, routines);
      const checked = other ? { ...proposal, problem: `a sprout named "${other}" already exists — pick another name` } : proposal;
      const replaces = draftReplaces(name, routines, now());
      // Apply inherited fields before building the card so the card always matches what Save writes.
      const prior = routines.find((r) => r.name === name);
      const inherited: Routine = {
        ...checked.routine,
        ...(prior?.projects && checked.routine.projects === undefined ? { projects: prior.projects } : {}),
        ...(prior?.feedBrain && checked.routine.feedBrain === undefined ? { feedBrain: true as const } : {}),
      };
      const shown = checked.problem ? checked : { ...checked, routine: inherited };
      const id = deps.newId();
      pending.set(id, { routine: shown.routine, replaces, prior: snapshot(name, routines), owner, ...(shown.problem ? { problem: shown.problem } : {}) });
      while (pending.size > PENDING_DRAFTS_MAX) pending.delete(pending.keys().next().value!);
      const context = {
        ...(shown.routine.feedBrain && deps.proactivity?.() === "off" ? { checkInsOff: true } : {}),
        ...(shown.routine.sinks?.notify && !deps.notify ? { noNotify: true } : {}),
      };
      return routineDraftCard(id, shown, replaces, homeDestination(deps.personaName?.() ?? "Bean", await deps.homeDms?.()), context);
    },
    /** Saves it on (a watch seeded from now). Everything the card showed is checked again first:
     * the draft, its end date, and the sprout it replaces (its state and its whole definition).
     * The card is claimed before the first await, so a double tap saves once; a refusal or a failed
     * save gives it back only while its chat (`live`) still holds it. */
    save: async (id: unknown, owner: string, live: () => boolean): Promise<RoutineDraftResult> => {
      const p = typeof id === "string" ? pending.get(id) : undefined;
      if (!p || p.owner !== owner) return { ok: false, error: EXPIRED };
      if (p.problem) return { ok: false, error: p.problem };
      pending.delete(id as string);
      const giveBack = (error: string): RoutineDraftResult => {
        if (live()) pending.set(id as string, p);
        return { ok: false, error };
      };
      const name = p.routine.name;
      let routines: Routine[];
      try { routines = await deps.loadRoutines(); } catch (err) { return giveBack(err instanceof Error ? err.message : String(err)); }
      const at = now();
      const problem = problemOf(p.routine);
      if (problem) return giveBack(problem);
      const other = clash(name, routines);
      if (other) return giveBack(`a sprout named "${other}" already exists — pick another name`);
      if (draftReplaces(name, routines, at) !== p.replaces || snapshot(name, routines) !== p.prior) return giveBack(`"${name}" changed since this card — ask me again.`);
      if (hasEnded(p.routine, at)) return giveBack("Its end date has passed — ask me again with a later one.");
      // A replacement keeps its display-only "Listed under" (as chatops does), and the owner's
      // Seeds opt-in (#1158) — the model never writes it, so a rewrite would silently drop it.
      const prior = routines.find((r) => r.name === name);
      const listed = prior?.projects && p.routine.projects === undefined ? { ...p.routine, projects: prior.projects } : p.routine;
      const draft = prior?.feedBrain && listed.feedBrain === undefined ? { ...listed, feedBrain: true } : listed;
      try {
        if (draft.watch) {
          // Saved off, then seeded from now: items already in the feed aren't news. Replacing an
          // ended sprout keeps its old end until the seed commits the new one with `enabled` (the
          // save refuses a later end on an ended sprout that stays off).
          const { until: _until, ...rest } = draft;
          const keep = prior && !prior.enabled && hasEnded(prior, at) ? prior.until : draft.until;
          await deps.save({ ...rest, ...(keep !== undefined ? { until: keep } : {}), enabled: false });
          try {
            await deps.enableWatch(name, draft.until ?? null);
          } catch (err) {
            return { ok: false, error: `Saved "${name}" switched off — couldn't check its feed: ${err instanceof Error ? err.message : String(err)}` };
          }
        } else {
          await deps.save({ ...draft, enabled: true });
        }
      } catch (err) {
        return giveBack(err instanceof Error ? err.message : String(err)); // nothing was saved: the card can try again
      }
      return { ok: true, name };
    },
    /** A chat (mount key) was released: its unconfirmed cards go with it. */
    release: (owner: string): void => {
      for (const [id, p] of pending) if (p.owner === owner) pending.delete(id);
    },
  };
}
