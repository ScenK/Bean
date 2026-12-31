import {
  caseClash, chatRoutineProblem, definitionSnapshot, draftNames, draftReplaces, hasEnded, homeDestination, ownerApproved, routineDraftCard, sproutChanges, unreadableNameProblem,
  type CliModels, type HomeDms, type NotifyVia, type Proactivity, type Destination, type DraftReplaces, type ProposedRoutine, type Routine, type RoutineAuthoring, type RoutineDraftCard,
} from "@bean/core";
import type { ClientId } from "./shell-ops.js";

// propose_routine on the desktop (#982): the card is the owner's one-tap confirm of a sprout Bean
// drafted. The host keeps each draft (as checked when the card was built) and the saved definition
// it would replace; the renderer hands back only the card id, so it can't change what gets saved.

/** `partial` = something was saved: the draft is used up. */
export type RoutineDraftResult = { ok: true; name: string } | { ok: false; error: string; partial?: true };

/** Who gets propose_routine (#1539): local windows, and a remote shell that announced it renders the card —
 * an older v9 shell would show nothing to Save. */
export const canSaveDrafts = (
  attachments: { isClient: (c: ClientId) => boolean; hasFeature: (c: ClientId, f: "routineDrafts") => boolean }, clientId: ClientId,
): boolean => !attachments.isClient(clientId) || attachments.hasFeature(clientId, "routineDrafts");

export interface RoutineDraftDeps {
  loadRoutines: () => Promise<Routine[]>;
  /** Files `loadRoutines` skips (core's `unreadableRoutineFiles`): a draft may not take their names. */
  unreadable: () => Promise<{ file: string; error: string }[]>;
  /** The Sprouts panel's save (`buildRoutineHandlers().save`: the lane, restore and rebase). `prior` =
   * the saved definition's JSON the card was built on: "changed", nothing saved, once it differs. */
  save: (routine: Routine, prior: string | undefined) => Promise<"saved" | "changed">;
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
  /** How this core notifies the owner: the tool offers `sinks.notify` (#1222). Absent = it can't. */
  notify?: NotifyVia;
  /** With "phone": whether one would get it now, read per card. */
  phonesReady?: () => boolean;
  /** Settings' proactivity, read per card: a feedBrain draft says when check-ins are off (#1222). */
  proactivity?: () => Proactivity;
  now?: () => Date;
}

/** `prior` = the replaced sprout's definition the draft was written from: Save refuses once it changed.
 * `owner` = the chat whose turn built the card: only it may Save, and it goes when the chat does. */
interface PendingDraft { routine: Routine; replaces: DraftReplaces | undefined; prior: string | undefined; owner: string; problem?: string }

/** Unconfirmed cards kept here; the oldest is dropped past this (its Save then says so). */
const PENDING_DRAFTS_MAX = 20;

const EXPIRED = "This draft has expired — ask me again.";

export function buildRoutineDraftHandlers(deps: RoutineDraftDeps) {
  const now = deps.now ?? (() => new Date());
  const pending = new Map<string, PendingDraft>();
  const problemOf = (routine: unknown): string | null =>
    chatRoutineProblem(routine, "desktop", [], deps.cliModels(), undefined, deps.destinations());
  return {
    /** converse()'s propose_routine input for a local chat: every name, sorted, for the tool text. */
    authoring: (routines: Routine[]): RoutineAuthoring => {
      const names = draftNames(routines, now());
      return {
        transport: "desktop", existing: names.existing, saved: routines, listed: { live: names.live, archived: names.archived },
        recipients: [], cliModels: deps.cliModels(), destinations: deps.destinations(),
        ...(deps.notify ? { notify: deps.notify } : {}),
      };
    },
    /** Builds the card and keeps the draft for its Save. */
    propose: async (proposal: ProposedRoutine, owner: string): Promise<RoutineDraftCard> => {
      const routines = await deps.loadRoutines();
      const name = String(proposal.routine.name);
      const other = caseClash(name, routines);
      // converse() carried the saved fields into the draft, so that definition must still be the saved one.
      const problem = proposal.problem ?? unreadableNameProblem(name, await deps.unreadable()) ?? (other ? `a sprout named "${other}" already exists — pick another name`
        : definitionSnapshot(name, routines) !== proposal.prior ? `"${name}" changed while I was drafting — ask me again` : undefined);
      const shown = problem ? { ...proposal, problem } : proposal;
      const replaces = draftReplaces(name, routines, now());
      const id = deps.newId();
      pending.set(id, { routine: shown.routine, replaces, prior: proposal.prior, owner, ...(problem ? { problem } : {}) });
      while (pending.size > PENDING_DRAFTS_MAX) pending.delete(pending.keys().next().value!);
      const context = {
        ...(shown.routine.feedBrain && deps.proactivity?.() === "off" ? { checkInsOff: true } : {}),
        ...(shown.routine.sinks?.notify ? {
          ...(deps.notify ? { notify: deps.notify } : {}), ...(!deps.notify || (deps.notify === "phone" && !deps.phonesReady?.()) ? { noNotify: true } : {}),
        } : {}),
      };
      const card = routineDraftCard(id, shown, replaces, homeDestination(deps.personaName?.() ?? "Bean", await deps.homeDms?.()), context);
      const prior = problem ? undefined : routines.find((r) => r.name === name);
      // Against what a successful Save leaves in place: on, approved, a watch with the draft's own end.
      return prior ? { ...card, changes: sproutChanges(prior, ownerApproved({ ...shown.routine, enabled: true })) } : card;
    },
    /** Saves it on (a watch seeded from now). Everything the card showed is checked again first:
     * the draft, its end date, and the sprout it replaces (its state and its whole definition).
     * The card is claimed before the first await, so a double tap saves once; a refusal or a failed
     * save gives it back only while its chat is still there (`live`). */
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
      const problem = problemOf(p.routine) ?? unreadableNameProblem(name, await deps.unreadable());
      if (problem) return giveBack(problem);
      const other = caseClash(name, routines);
      if (other) return giveBack(`a sprout named "${other}" already exists — pick another name`);
      if (draftReplaces(name, routines, at) !== p.replaces || definitionSnapshot(name, routines) !== p.prior) return giveBack(`"${name}" changed since this card — ask me again.`);
      if (hasEnded(p.routine, at)) return giveBack("Its end date has passed — ask me again with a later one.");
      // Inherited fields are already in: converse() took them from this same definition (`p.prior`).
      const prior = routines.find((r) => r.name === name);
      const draft = p.routine;
      const changed = `"${name}" changed since this card — ask me again.`;
      try {
        if (draft.watch) {
          // Saved off, then seeded from now: items already in the feed aren't news. Replacing an
          // ended sprout keeps its old end until the seed commits the new one with `enabled` (the
          // save refuses a later end on an ended sprout that stays off).
          const { until: _until, ...rest } = draft;
          const keep = prior && !prior.enabled && hasEnded(prior, at) ? prior.until : draft.until;
          if (await deps.save({ ...rest, ...(keep !== undefined ? { until: keep } : {}), enabled: false }, p.prior) === "changed") return giveBack(changed);
          try {
            await deps.enableWatch(name, draft.until ?? null);
          } catch (err) {
            return { ok: false, partial: true, error: `Saved "${name}" switched off — couldn't check its feed: ${err instanceof Error ? err.message : String(err)}` };
          }
        } else {
          if (await deps.save({ ...draft, enabled: true }, p.prior) === "changed") return giveBack(changed);
        }
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        // The save can fail after its write (a restored sprout's schedule): that card must not be offered again.
        const after = await deps.loadRoutines().catch(() => undefined);
        if (after && definitionSnapshot(name, after) !== p.prior) return { ok: false, partial: true, error: `"${name}" was saved, but its schedule may not be right — check Sprouts: ${why}` };
        return giveBack(why); // nothing was saved: the card can try again
      }
      return { ok: true, name };
    },
    /** A chat ended or went off the record: its unconfirmed cards go with it. */
    release: (owner: string): void => {
      for (const [id, p] of pending) if (p.owner === owner) pending.delete(id);
    },
  };
}
