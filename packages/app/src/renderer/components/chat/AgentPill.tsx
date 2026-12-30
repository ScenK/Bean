import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AvailableModel, LiveCli, Project } from "@bean/core";
import { effortLabel } from "@bean/core/models";
import { AgentAvatar, agentLabel } from "../../shared/AgentAvatar.js";
import { ModelEffortMenu } from "../../shared/ModelEffortMenu.js";
import type { AgentId } from "../../shared/chat-types.js";
import { agentModels, isLiveAgent } from "./agent-mode.js";

const GAP = 6;
const VIEWPORT_MARGIN = 8;

type Segment = "agent" | "project" | "model";

export const PROJECT_LOCKED = "End all to change project";
export const PLAN_PROJECT_LOCKED = "Stop the plan to change project";

/**
 * The chat composer's unified agent pill: visually one single bordered pill with `·` separators,
 * logically split into independent interactive segments:
 * - Bean mode: `[ 🫘 Bean · default ▾ ]` — no Project (Bean's brain has no filesystem); the second
 *   segment is this chat's reasoning effort for Bean's own model.
 * - Agent mode: `[ ✦ Claude Code · Bean · opus · high ▾ ]` — clicking each segment opens only its
 *   own focused popover (Agent / Project / combined Model + Effort).
 */
export function AgentPill({
  disabled,
  mode,
  liveAgents,
  projects,
  agentProject,
  runModels,
  model,
  effort,
  live,
  projectLocked,
  onPickAgent,
  onPickProject,
  onPickModel,
  onPickEffort,
  beanEfforts = [],
  beanName = "Bean",
}: {
  disabled?: boolean;
  mode: AgentId;
  liveAgents: readonly LiveCli[];
  projects: readonly Project[];
  agentProject: string;
  runModels: readonly AvailableModel[];
  /** Effective model id (live session's model, or next fresh start's model). */
  model?: string;
  /** Effective effort level (live session's effort, or next fresh start's effort). */
  effort?: string;
  /** The focused agent's open session: its model/effort are locked. */
  live?: { projectPath?: string; model?: string; effort?: string };
  /** Why the project can't change: an agent is open (#1453), every session sharing the chat's one, or a plan holds it. */
  projectLocked?: string;
  onPickAgent: (agent: AgentId) => void;
  onPickProject: (path: string) => void;
  onPickModel: (model: string) => void;
  /** Bean mode: `undefined` = the model's default. */
  onPickEffort: (effort: string | undefined) => void;
  /** Efforts Bean's own model offers (Bean mode's effort segment); empty = no segment. */
  beanEfforts?: readonly string[];
  /** The persona's display name for `bean`. */
  beanName?: string;
}) {
  const [open, setOpen] = useState<Segment | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const agentBtnRef = useRef<HTMLButtonElement>(null);
  const projectBtnRef = useRef<HTMLButtonElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | undefined>(undefined);

  const agentMode = isLiveAgent(mode);
  const models = agentMode ? agentModels(runModels, mode) : [];
  const shownProjectPath = live?.projectPath ?? agentProject;
  // A path outside projects.json (an adopted Discord session's, #1588) says so instead of showing in full.
  const projectName = projects.find((p) => p.path === shownProjectPath)?.name
    ?? (shownProjectPath ? `${shownProjectPath.split(/[\\/]/).filter(Boolean).pop() ?? shownProjectPath} (not in your projects)` : "scratch");
  const modelLabel = model ? (runModels.find((m) => m.id === model)?.label ?? model) : undefined;
  const hasModelSegment = agentMode ? models.length > 0 || !!modelLabel : beanEfforts.length > 0;

  // A mode switch while the Project/Model popover is open closes it (its contents change).
  useEffect(() => {
    if (open === "project" || open === "model") setOpen(null);
  }, [agentMode]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(null); }
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const anchorFor = (seg: Segment | null): HTMLElement | null => {
    if (seg === "project") return projectBtnRef.current;
    if (seg === "model") return modelBtnRef.current;
    return agentBtnRef.current;
  };

  useLayoutEffect(() => {
    if (!open) { setPos(undefined); return; }
    const reposition = (): void => {
      const trigger = anchorFor(open) ?? rootRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const rect = trigger.getBoundingClientRect();
      const panelHeight = panel.offsetHeight;
      const panelWidth = panel.offsetWidth;
      const spaceBelow = window.innerHeight - rect.bottom - GAP - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - GAP - VIEWPORT_MARGIN;
      const openUp = panelHeight > spaceBelow && spaceAbove > spaceBelow;
      const avail = openUp ? spaceAbove : spaceBelow;
      const maxHeight = Math.max(120, Math.min(panelHeight, avail));
      const left = Math.min(
        Math.max(rect.left, VIEWPORT_MARGIN),
        window.innerWidth - panelWidth - VIEWPORT_MARGIN,
      );
      const top = openUp ? rect.top - GAP - maxHeight : rect.bottom + GAP;
      setPos({ top, left, maxHeight });
    };
    reposition();
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [open, mode, model, effort, models.length, projects.length]);

  const toggle = (seg: Segment): void => {
    if (disabled) return;
    setOpen((cur) => (cur === seg ? null : seg));
  };

  const close = (): void => setOpen(null);

  return (
    <div class="bean-chip-menu" ref={rootRef}>
      <div class={`bean-agent-chip bean-agent-pill${disabled ? " bean-agent-pill--disabled" : ""}${open ? " bean-agent-pill--open" : ""}`}>
        <button
          ref={agentBtnRef}
          type="button"
          class={`bean-agent-seg bean-agent-seg--agent${open === "agent" ? " bean-agent-seg--on" : ""}`}
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open === "agent"}
          onClick={() => toggle("agent")}
        >
          <AgentAvatar agent={mode} size={16} />
          <span class="bean-agent-seg-text">{agentLabel(mode, beanName)}</span>
          {!agentMode && !hasModelSegment ? <>{" "}<span class="bean-chip-menu-caret">{open === "agent" ? "▴" : "▾"}</span></> : null}
        </button>
        {agentMode ? (
          <>
            <span class="bean-agent-sep" aria-hidden="true"> · </span>
            <button
              ref={projectBtnRef}
              type="button"
              class={`bean-agent-seg bean-agent-seg--project${open === "project" ? " bean-agent-seg--on" : ""}${projectLocked ? " bean-agent-seg--locked" : ""}`}
              disabled={disabled}
              aria-haspopup="menu"
              aria-expanded={open === "project"}
              aria-label={`Project: ${projectName}`}
              title={projectLocked ? `Project: ${projectName} · ${projectLocked}` : `Project: ${projectName}`}
              onClick={() => toggle("project")}
            >
              <span class="bean-agent-seg-text">{projectName}</span>
              {!hasModelSegment ? <>{" "}<span class="bean-chip-menu-caret">{open ? "▴" : "▾"}</span></> : null}
            </button>
          </>
        ) : null}
        {hasModelSegment ? (
          <>
            <span class="bean-agent-sep" aria-hidden="true"> · </span>
            <button
              ref={modelBtnRef}
              type="button"
              class={`bean-agent-seg bean-agent-seg--model${open === "model" ? " bean-agent-seg--on" : ""}${live ? " bean-agent-seg--locked" : ""}`}
              disabled={disabled}
              aria-haspopup="menu"
              aria-expanded={open === "model"}
              aria-label={agentMode ? `Model: ${modelLabel ?? "default"}${effort ? `, effort ${effortLabel(effort)}` : ""}` : `Effort: ${effort ? effortLabel(effort) : "default"}`}
              title={live ? "End session to change model" : undefined}
              onClick={() => toggle("model")}
            >
              <span class="bean-agent-seg-text">
                {agentMode
                  ? <>{modelLabel ?? "CLI default"}{effort ? ` · ${effortLabel(effort)}` : ""}</>
                  : effort ? effortLabel(effort) : "default"}
              </span>{" "}
              <span class="bean-chip-menu-caret">{open ? "▴" : "▾"}</span>
            </button>
          </>
        ) : null}
      </div>

      {open ? (
        <div
          ref={panelRef}
          class="bean-chip-menu-panel"
          style={{
            visibility: pos ? "visible" : "hidden",
            top: pos ? `${pos.top}px` : 0,
            left: pos ? `${pos.left}px` : 0,
            maxHeight: pos ? `${pos.maxHeight}px` : undefined,
          }}
        >
          {open === "agent" ? (
            <div class="bean-chip-menu-list">
              {(["bean", ...liveAgents] as AgentId[]).map((a) => (
                <button
                  key={a}
                  type="button"
                  class={`bean-chip-menu-row${a === mode ? " bean-chip-menu-row--on" : ""}`}
                  onClick={() => { onPickAgent(a); close(); }}
                >
                  <span class="bean-chip-menu-row-title"><AgentAvatar agent={a} size={16} /> {agentLabel(a, beanName)}</span>
                </button>
              ))}
            </div>
          ) : open === "project" ? (
            <div class="bean-chip-menu-list">
              <div class="bean-chip-menu-hint">{projectLocked ? `Project · ${projectLocked}` : "Project"}</div>
              {[{ path: "", name: "No project — scratch workspace" }, ...projects].map((p) => (
                <button
                  key={p.path || "__scratch__"}
                  type="button"
                  disabled={projectLocked !== undefined}
                  class={`bean-chip-menu-row${p.path === shownProjectPath ? " bean-chip-menu-row--on" : ""}${p.path ? "" : " bean-chip-menu-row--no-project"}`}
                  onClick={() => { onPickProject(p.path); close(); }}
                >
                  {p.name}
                </button>
              ))}
            </div>
          ) : agentMode ? (
            <ModelEffortMenu
              models={models}
              cli={mode}
              selectedModel={model}
              selectedEffort={effort}
              disabled={!!live}
              headerHint={live ? "Model · End session to change model" : "Model"}
              onPickModel={(id) => { if (id) onPickModel(id); }}
              onPickEffort={(eff) => { if (eff) onPickEffort(eff); }}
              close={close}
            />
          ) : (
            <ModelEffortMenu
              models={[]}
              selectedEffort={effort}
              allowUnsetEffort
              fallbackEfforts={beanEfforts}
              onPickModel={() => {}}
              onPickEffort={onPickEffort}
              close={close}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
