import { randomUUID } from "node:crypto";
import type { ProposedTodo } from "../converse.js";

/** A pending confirm-first todo draft awaiting a Queue/Cancel tap on its card. */
export interface PendingTodo {
  id: string;
  todo: ProposedTodo;
  conversationId: string;
  proposedBy: string;
  /** The requester's platform id: only they (or the owner) may tap Queue/Cancel, and a
   * non-owner's todo is stamped with it. */
  requesterId: string;
  /** Requested by a non-owner: the routine must be member-eligible and the todo is stamped. */
  member: boolean;
  /** Where the todo's result is reported (#923): `channel` absent = the owner's DM. Absent = no
   * report (a member's DM — the outbox can only DM the owner by default). */
  report?: { channel?: string };
  /** The owner's answer to a plain sprout's post (#1135): owner-only taps, queued as an answer. */
  answer?: boolean;
  /** Its card said what holds the sprout and offered to run it once anyway (#1673). Frozen here: a tap
   * only names the proposal. */
  force?: true;
  cardActivityId?: string;
  createdAt: number;
}

const EXPIRY_MS = 10 * 60_000;

/** Pending confirm-first todo proposals — the todo counterpart to ProposalStore.
 * claim() is one-shot so two members tapping Queue on the same card can't double-queue. */
export class TodoProposalStore {
  private byId = new Map<string, PendingTodo>();

  constructor(private nowMs: () => number = () => Date.now()) {}

  add(p: Omit<PendingTodo, "id" | "createdAt">): PendingTodo {
    // Random, not a counter: a card from before a bot restart must never claim a new proposal (#1719).
    const full: PendingTodo = { ...p, id: `todo-${randomUUID()}`, createdAt: this.nowMs() };
    this.byId.set(full.id, full);
    return full;
  }

  setCardActivityId(id: string, activityId: string): void {
    const p = this.byId.get(id);
    if (p) p.cardActivityId = activityId;
  }

  /** Read without claiming — for checks that must leave a refused card usable. */
  peek(id: string): PendingTodo | undefined {
    return this.byId.get(id);
  }

  claim(id: string): PendingTodo | undefined {
    const p = this.byId.get(id);
    if (!p) return undefined;
    this.byId.delete(id);
    if (this.nowMs() - p.createdAt > EXPIRY_MS) return undefined;
    return p;
  }
}
