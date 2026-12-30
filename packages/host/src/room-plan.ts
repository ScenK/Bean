import type { DeviceKind } from "@bean/core";
import type { ChatRoom, ChatRoomStore } from "./chat-rooms.js";
import { roomPlanGuard, type RoomPlan, type RoomPlanDo, type RoomPlanReply } from "./contract.js";
import type { PlanAnswer, PlanTasks } from "./plan-tasks.js";
import type { RoomAdapters } from "./room-adapters.js";
import { fencedCalls, type FenceDeps } from "./room-live.js";

// The controls on a chat's plan (#1949), from any window in the chat. The grant in plan-tasks.ts decides; what changed reaches every
// window through the plan's card and `RoomMeta.plan`. See .memory/project-interactive-plans.md.

export interface RoomPlanDeps extends FenceDeps {
  rooms: Pick<ChatRoomStore, "peek" | "allows" | "deviceOf">;
  adapters: Pick<RoomAdapters, "chatOf" | "planControl" | "planGraduate">;
  plans: Pick<PlanTasks, "stop" | "pause" | "control" | "reassign" | "graduate" | "undoNote">;
  /** Why nothing new can start now (a core update), or undefined. */
  refuseStart: () => string | undefined;
}

/** These make the plan go on. */
const STARTS: ReadonlySet<RoomPlanDo["do"]> = new Set<RoomPlanDo["do"]>(["approve", "resume", "retry", "skip", "oneMore", "continueExpired", "reassign"]);

export function buildRoomPlanHandler({ plans, refuseStart, ...deps }: RoomPlanDeps) {
  const { rooms, adapters } = deps;
  /** The last control that worked in a chat: the same one from another device hears who was first. */
  const last = new WeakMap<ChatRoom, { what: string; by: DeviceKind | undefined }>();

  const act = (k: string, id: string, req: RoomPlanDo): Promise<PlanAnswer> => {
    switch (req.do) {
      case "graduate": return adapters.planGraduate(k, req.planId, req.name, () => plans.graduate(id, req.planId, req.name));
      case "pause": return adapters.planControl(k, req.planId, async () => plans.pause(id, req.planId, req));
      case "undoNote": return adapters.planControl(k, req.planId, () => plans.undoNote(id, req.planId, req.version));
      case "reassign": return adapters.planControl(k, req.planId, () => plans.reassign(id, req.planId, req.stepId, req.cli, req.generation));
      default: {
        const planId = "planId" in req ? req.planId : undefined;
        if (req.do === "stop") return adapters.planControl(k, planId, () => plans.stop(id, "cardId" in req ? { cardId: req.cardId } : { planId }));
        const { generation = 0, stepId = "" } = req as { generation?: number; stepId?: string };
        return adapters.planControl(k, planId, () => plans.control(id, planId, req.do, generation, stepId));
      }
    }
  };

  return fencedCalls<RoomPlan, RoomPlanReply>(deps, roomPlanGuard, async (_client, k, room, { mountId: _m, clientMsgId: _i, ...req }) => {
    // These always go through: during a core update and in a chat that can't be written.
    if (req.do !== "stop" && req.do !== "pause" && req.do !== "status") {
      if (room.refusal) return { refused: "This chat can't be changed right now." };
      const latched = STARTS.has(req.do) ? refuseStart() : undefined;
      if (latched !== undefined) return { refused: latched };
    }
    if (req.do === "stop" && "cardId" in req && !room.state.items.some((it) => it.kind === "plan" && it.id === req.cardId)) return { refused: "That plan isn't in this chat any more." };
    const what = JSON.stringify(req);
    const r = await act(k, room.chatId, req);
    if ("ok" in r || (req.do === "stop" && r.gone)) {
      if (last.get(room)?.what !== what) last.set(room, { what, by: rooms.deviceOf(k) });
      return { ok: true };
    }
    const first = last.get(room);
    return { refused: r.error, ...(first?.what === what && first.by ? { actedBy: first.by } : {}) };
  });
}
