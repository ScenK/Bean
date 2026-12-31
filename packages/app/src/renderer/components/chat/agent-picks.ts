import { useEffect, useRef, useState } from "preact/hooks";
import type { AvailableModel, LiveCli } from "@bean/core";
import type { AgentId } from "../../shared/chat-types.js";
import { isLiveAgent, LIVE_AGENTS, liveEffortKey, liveModelKey, liveProjectKey, resolveAgentSelection, type AgentPick, type AgentPicks } from "./agent-mode.js";

/** What each addressee starts with next: an agent's project, model and per-model effort (#612), and Bean's own effort. A pick is
 * this window's; the ones a session started on are remembered for the next chat. */
export function useAgentPicks(on: { runModels: readonly AvailableModel[]; mode: () => AgentId; isOpen: (agent: LiveCli) => boolean }) {
  const { runModels } = on;
  // The agent's model + effort for the next fresh start (resolved against clis.json).
  const [agentModel, setAgentModelState] = useState("");
  const agentModelRef = useRef("");
  const [agentEffort, setAgentEffortState] = useState<string | undefined>(undefined);
  const agentEffortRef = useRef<string | undefined>(undefined);
  const show = (model: string | undefined, effort: string | undefined): void => {
    agentModelRef.current = model ?? "";
    setAgentModelState(agentModelRef.current);
    agentEffortRef.current = effort;
    setAgentEffortState(effort);
  };
  // Bean's own reasoning effort for this chat's turns (the pill's Bean segment); undefined = the
  // model's default. Per chat, never remembered: there is no global effort (Settings has none).
  const [beanEffort, setBeanEffortState] = useState<string | undefined>(undefined);
  const beanEffortRef = useRef<string | undefined>(undefined);
  // Each agent's last project + model + per-model effort: seeded at mount from model memory,
  // updated by chip picks, restored on a switch to that agent. Read synchronously — `@claude <ask>`
  // restores and starts in one tick.
  const [picks, setPicksState] = useState<AgentPicks>({});
  const picksRef = useRef<AgentPicks>({});
  // Agents whose next session isn't their last one reopened: you picked a model or effort, or the last one can't be. Until one is open.
  const freshRef = useRef(new Set<LiveCli>());
  const update = (agent: LiveCli, patch: AgentPick): void => {
    const cur = picksRef.current[agent];
    const efforts = patch.efforts ? { ...cur?.efforts, ...patch.efforts } : cur?.efforts;
    picksRef.current = {
      ...picksRef.current,
      [agent]: { ...cur, ...patch, ...(efforts ? { efforts } : {}) },
    };
    setPicksState(picksRef.current);
  };

  useEffect(() => {
    // An absent key stays absent (project: keep the window's; model: resolved to first configured).
    // A pick made before the read lands wins over it.
    for (const cli of LIVE_AGENTS) {
      void Promise.all([window.bean.getModelMemory(liveModelKey(cli)), window.bean.getModelMemory(liveProjectKey(cli))]).then(([model, project]) => {
        const seeded: AgentPick = { ...(typeof model === "string" ? { model } : {}), ...(typeof project === "string" ? { project } : {}) };
        update(cli, { ...seeded, ...picksRef.current[cli] });
      }, () => {});
    }
  }, []);
  // Seed remembered per-model effort once models load (only for models that declare efforts).
  useEffect(() => {
    for (const m of runModels) {
      if (!m.effortsByCli) continue;
      for (const cli of LIVE_AGENTS) {
        if (!m.effortsByCli[cli]?.efforts.length) continue;
        if (picksRef.current[cli]?.efforts?.[m.id] !== undefined) continue;
        void window.bean.getModelMemory(liveEffortKey(cli, m.id)).then((eff) => {
          if (typeof eff === "string" && eff && picksRef.current[cli]?.efforts?.[m.id] === undefined) {
            update(cli, { efforts: { [m.id]: eff } });
          }
        }, () => {});
      }
    }
  }, [runModels]);

  return {
    picks, picksRef, freshRef, beanEffortRef, update, show,
    /** The agent's remembered picks, checked against what's configured now. */
    restore: (agent: LiveCli): void => {
      const pick = picksRef.current[agent];
      const { model, effort } = resolveAgentSelection(runModels, agent, pick?.model, undefined, pick?.efforts);
      show(model, effort);
    },
    // A session runs on the model/effort it started with: the chip's model/effort controls are disabled meanwhile.
    pickModel: (model: string): void => {
      const agent = on.mode();
      if (!isLiveAgent(agent) || on.isOpen(agent)) return;
      const same = model === agentModelRef.current;
      const resolved = resolveAgentSelection(runModels, agent, model, same ? agentEffortRef.current : undefined, picksRef.current[agent]?.efforts);
      show(resolved.model, resolved.effort);
      update(agent, { model: resolved.model ?? "" });
      freshRef.current.add(agent); // the last session has its own model
    },
    pickEffort: (effort: string | undefined): void => {
      const agent = on.mode();
      if (agent === "bean") { beanEffortRef.current = effort; setBeanEffortState(effort); return; }
      if (!effort || !isLiveAgent(agent) || on.isOpen(agent)) return;
      const resolved = resolveAgentSelection(runModels, agent, agentModelRef.current, effort, picksRef.current[agent]?.efforts);
      show(agentModelRef.current, resolved.effort);
      freshRef.current.add(agent);
      if (resolved.model && resolved.effort) update(agent, { efforts: { [resolved.model]: resolved.effort } });
    },
    /** What `agent` starts on. The chip's model is the addressee's: any other agent starts on its own remembered picks. */
    start: (agent: LiveCli): ReturnType<typeof resolveAgentSelection> => {
      const addressed = agent === on.mode();
      const pick = picksRef.current[agent];
      return resolveAgentSelection(runModels, agent, addressed ? agentModelRef.current : pick?.model, addressed ? agentEffortRef.current : undefined, pick?.efforts);
    },
    // After a fresh start the user chose: the next chat (and chatops' next live card, for the model)
    // opens on these. Model, project, then per-model effort, in order; a failed write never fails the session.
    remember: async (agent: LiveCli, projectPath: string, model: string | undefined, effort: string | undefined): Promise<void> => {
      try {
        await window.bean.setModelMemory(liveModelKey(agent), model ?? "");
        await window.bean.setModelMemory(liveProjectKey(agent), projectPath);
        if (model && effort) await window.bean.setModelMemory(liveEffortKey(agent, model), effort);
      } catch (err) {
        console.error("couldn't remember the agent's picks:", err);
      }
    },
    /** What the chip shows for `mode`. */
    chip: (mode: AgentId): { model: string; effort: string | undefined } => {
      if (!isLiveAgent(mode)) return { model: "", effort: beanEffort };
      const { model, effort } = resolveAgentSelection(runModels, mode, agentModel, agentEffort, picks[mode]?.efforts);
      return { model: model ?? "", effort };
    },
  };
}
