import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ChatItem } from "../../shared/chat-types.js";
import { blockedLine, CardRow } from "./CardBubble.js";
import { lostEdits, useCardDraft } from "./card-draft.js";
import { ChipMenu } from "../../shared/ChipMenu.js";
import { ModelEffortMenu } from "../../shared/ModelEffortMenu.js";
import { AgentAvatar } from "../../shared/AgentAvatar.js";
import type { AvailableModel, CliName, Project } from "@bean/core";
import { effortLabel, normalizeModelSelection, pickEffort, pickModel, resolveCliModelSelection } from "@bean/core/models";
import { useCoreStatus } from "../../shared/core-status.js";
import { FOLLOW_UP_MAX } from "@bean/core/delegate-grant";
import { ImageRow } from "./ImageRow.js";
import type { LoadedImage } from "./agent-images.js";

type DelegateItem = Extract<ChatItem, { kind: "delegate" }>;

const STATE_LABEL: Record<DelegateItem["state"], string> = {
  pending: "Delegate",
  starting: "Starting",
  running: "Working",
  done: "Finished",
  failed: "Failed",
  cancelled: "Cancelled",
  dismissed: "Dismissed",
  expired: "Expired",
  interrupted: "Interrupted",
};

const CUT_START = "Unconfirmed: Bean restarted as this was starting. It may have run, so check the project first.";

// Copies `cd '<project>' && <cli resume id>` so the user can reopen the session by hand.
function ResumeReceipt({ receipt }: { receipt: NonNullable<DelegateItem["receipt"]> }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    navigator.clipboard.writeText(receipt.command).then(() => setCopied(true), () => {});
  };
  return (
    <button type="button" class="bean-delegate-link" title={`${receipt.label}\n${receipt.command}`} onClick={copy}>
      {copied ? "Copied" : "Copy resume command"}
    </button>
  );
}

export function DelegateCard({
  item,
  blocked,
  confirming,
  onConfirm,
  onDismiss,
  onCancelTask,
  cliOptions,
  delegateCli,
  modelOptions,
  projectOptions,
  browser,
  granted,
  onContinueLive,
  onRunAgain,
  lastUsedModel,
  lastUsedEffort,
  autoFocus,
  onReturnFocus,
  onPreview,
  notSaved,
  onEdited,
}: {
  item: DelegateItem;
  /** Why this core can't start it. */
  blocked?: string;
  /** Start was pressed and not answered yet: it may be starting, so nothing can be taken back. */
  confirming?: boolean;
  /** projectPath "" = scratch workspace (main maps it). `cli` is the CLI the card shows; main runs
   * exactly it or fails the task. `model` is unset when that CLI lists none (it runs its default). */
  onConfirm: (editedPrompt: string, choice: { projectPath: string; model?: string; effort?: string; cli?: CliName }) => void;
  onDismiss: () => void;
  onCancelTask: () => void;
  cliOptions?: CliName[];
  /** Settings' delegate CLI preference ("" = auto) — with the remembered model, picks the default CLI. */
  delegateCli?: string;
  /** Configured models annotated with which enabled CLIs support each; the menu lists the chosen CLI's. */
  modelOptions?: AvailableModel[];
  /** The project picker's rows (ChatPanel lists the skill's assigned projects first). "No project —
   * scratch" is always offered alongside them. */
  projectOptions?: Project[];
  /** Display only — main re-resolves the skill's `browser:` frontmatter at launch. */
  browser?: boolean;
  /** This card's task grant is live: follow-ups continue its session with no card (epic #1111). */
  granted?: boolean;
  /** Set only when Continue live is offered (eligible receipt, CLI enabled, no live session). */
  onContinueLive?: () => void;
  /** Set only on the card offering Run again (Start again when it never ran) — ChatSession's runAgainCardId. */
  onRunAgain?: () => void;
  /** The skill's remembered model — a default only, so a late read never overwrites a pick. */
  lastUsedModel?: string;
  /** The skill's remembered effort — a default only, so a late read never overwrites a pick. */
  lastUsedEffort?: string;
  /** Only the card a `/` send just created: its Start takes focus so ↵ ↵ runs it. */
  autoFocus?: boolean;
  /** Start, Dismiss and Esc hand focus back to the composer. */
  onReturnFocus?: () => void;
  /** Opens an agent image thumbnail in the chat's preview. */
  onPreview?: (img: LoadedImage) => void;
  /** The chat is off the record, or was: its runs end with it. */
  notSaved?: boolean;
  /** The prompt or a choice differs from the proposal: only this window has that until Start. */
  onEdited?: () => void;
}) {
  const [showDetail, setShowDetail] = useState(false);
  // The composed prompt is rarely edited: folded behind "Edit prompt", the task line stands in for it —
  // unless there's no short ask (a started run's instruction becomes its prompt, so Run again copies it).
  const shortAsk = item.proposal.instruction !== item.proposal.composedPrompt;
  const [editing, setEditing] = useState(!shortAsk);
  const [elapsed, setElapsed] = useState(0);
  const pending = item.state === "pending";
  const { value: { prompt }, set, submit, lost } = useCardDraft({ prompt: item.proposal.composedPrompt }, pending, undefined);
  // Seeded from what the card saved (Bean's ask, or a Run again's last run); the resolvers below drop
  // a saved choice the enabled CLIs/models no longer offer, as they do for a remembered one.
  const [modelChoice, setModelChoice] = useState<string | undefined>(item.proposal.model);
  const [effortChoice, setEffortChoice] = useState<string | undefined>(item.effort);
  const [cliChoice, setCliChoice] = useState<CliName | undefined>(item.proposal.cli);
  const [projectPath, setProjectPath] = useState(item.proposal.projectPath);
  const edited = pending && (prompt !== item.proposal.composedPrompt || projectPath !== item.proposal.projectPath
    || cliChoice !== item.proposal.cli || modelChoice !== item.proposal.model || effortChoice !== item.effort);
  useEffect(() => { if (edited) onEdited?.(); }, [edited]);
  const startRef = useRef<HTMLButtonElement>(null);
  const models = modelOptions ?? [];
  const clis = cliOptions ?? [];
  // The real pair the run uses: the user's CLI pick, else the one main's resolveDelegateSelection
  // picks from Settings + the remembered model; then a model that CLI offers (pickModel keeps the
  // pick/remembered model only while the CLI offers it). Sent as-is, so the chip never lies.
  const preferred = clis.includes(delegateCli as CliName) ? delegateCli as CliName : clis[0];
  const cli = (cliChoice && clis.includes(cliChoice) ? cliChoice : undefined) ?? resolveCliModelSelection(models, clis, {
    ...(preferred ? { cli: preferred } : {}), ...(modelChoice ?? lastUsedModel ? { lastUsed: modelChoice ?? lastUsedModel } : {}),
  })?.cli;
  const cliModels = cli ? models.filter((m) => m.availableOn.includes(cli)) : [];
  const pickedModel = cli ? pickModel(models, cli, modelChoice, lastUsedModel) : undefined;
  const norm = cli ? normalizeModelSelection(models, cli, pickedModel) : {};
  const model = norm.model;
  const effort = cli && model ? pickEffort(models, cli, model, effortChoice, lastUsedEffort ?? norm.effort) : undefined;
  const modelLabel = model ? (models.find((m) => m.id === model)?.label ?? model) : "default model";
  // Once started, the card shows the project the run committed to (the core writes it back).
  const shownPath = pending ? projectPath : item.proposal.projectPath;
  const projectName = projectOptions?.find((p) => p.path === shownPath)?.name ?? (shownPath || "scratch");

  useEffect(() => { if (autoFocus && pending) startRef.current?.focus(); }, []);

  const start = (): void => {
    submit({ prompt });
    onConfirm(prompt, { projectPath, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(cli ? { cli } : {}) });
    onReturnFocus?.();
  };

  useEffect(() => {
    if (item.state !== "running" && item.state !== "starting") return;
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [item.state]);

  // A remote core (#812): the run is on its machine and goes on without this shell (#1926); a private chat's only for the grace
  // (@bean/host DISCONNECT_GRACE_MS).
  const core = useCoreStatus();
  const host = core.kind === "remote" ? core.host : "";
  const without = notSaved ? `Stops 30 minutes after this shell disconnects from ${host}` : `Keeps running on ${host} if this computer disconnects`;
  const starting = item.state === "starting";
  const running = item.state === "running";
  const mmss = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  // A failed/cancelled run's recovered final reply (#1506) — the agent's words, not a result.
  const reply = (item.state === "failed" || item.state === "cancelled") && item.final ? item.final : undefined;
  const hasOutput = (running && item.tail.length > 0) || (item.state === "done" && !!item.result) || !!reply;
  const outputToggle = hasOutput ? (
    <button type="button" class="bean-delegate-link" onClick={() => setShowDetail(!showDetail)}>
      {running ? (showDetail ? "Hide output" : `Show output (${item.tail.length})`)
        : reply ? (showDetail ? "Hide reply" : "Show reply")
        : showDetail ? "Hide result" : "Show result"}
    </button>
  ) : null;
  const output = hasOutput && showDetail
    ? <pre class="bean-card-prompt bean-delegate-output">{running ? item.tail.join("\n") : reply ?? item.result}</pre>
    : null;

  // Images the agent generated (#1408): under the status, without opening the result.
  const images = item.agentImages?.length
    ? <ImageRow images={item.images} agentImages={item.agentImages} onPreview={(img) => onPreview?.(img)} />
    : null;

  const runAgain = onRunAgain ? (
    <button type="button" class="bean-delegate-link" onClick={onRunAgain}>
      {item.state === "expired" ? "Start again" : "Run again"}
    </button>
  ) : null;

  // A started card is one header line — title, where it runs, status — plus a row of quiet links.
  const remote = core.kind === "remote" && (pending || starting || running);
  const browserNote = pending && cli === "codex" ? "uses your browser and computer" : "uses your browser";
  // Claude replied but never exited (#1505), or Bean restarted mid-start (#1925): maybe done, so a warning rather than Failed.
  const unconfirmed = (item.state === "failed" || item.state === "interrupted") && item.completionUnconfirmed === true;
  const status = pending ? null : unconfirmed ? (
    <span class="bean-delegate-state bean-delegate-state--unconfirmed">Unconfirmed</span>
  ) : (
    <span class={`bean-delegate-state bean-delegate-state--${item.state}`}>
      {running || starting ? `${STATE_LABEL[item.state]} ${mmss}` : STATE_LABEL[item.state]}
    </span>
  );
  const meta = (
    <span class="bean-delegate-meta">
      {`${item.proposal.cli ?? "agent"} · ${projectName}`}
      {remote ? <span title={without}>{` · on ${host}`}</span> : null}
      {browser ? <span title={browserNote}> · 🌐</span> : null}
    </span>
  );
  const links = (stop: string) => {
    const any = outputToggle || running || runAgain || item.receipt;
    return any ? (
      <div class="bean-delegate-links">
        {outputToggle}
        {running ? <button type="button" class="bean-delegate-link" onClick={onCancelTask}>{stop}</button> : null}
        {runAgain}
        {onContinueLive && item.receipt?.agent ? (
          <button type="button" class="bean-delegate-link" onClick={onContinueLive}>
            <AgentAvatar agent={item.receipt.agent} size={12} /> Continue live
          </button>
        ) : null}
        {item.receipt ? <ResumeReceipt receipt={item.receipt} /> : null}
      </div>
    ) : null;
  };
  // An unconfirmed run's error is core's COMPLETION_UNCONFIRMED copy — shown as a warning, not an error.
  const error = item.state === "failed" && item.error
    ? <div class={unconfirmed ? "bean-delegate-warning" : "bean-delegate-error"}>{item.error}</div>
    : item.state === "interrupted" && unconfirmed ? <div class="bean-delegate-warning">{CUT_START}</div> : null;

  // A `/skill rest` instruction is "skill — rest" (ChatSession); the title already names the skill.
  const skill = item.proposal.skillName;
  const instruction = item.proposal.instruction;
  const task = !shortAsk || (skill && instruction === skill) ? "" : skill && instruction.startsWith(`${skill} — `) ? instruction.slice(skill.length + 3) : instruction;

  // The card sits in a chat row behind the CLI's avatar, like an agent's reply bubble.
  const agent = (pending ? cli : item.proposal.cli) ?? "bean";
  const row = (card: JSX.Element) => <CardRow agent={agent}>{card}</CardRow>;

  // A follow-up resumed with no card (the user's, or Bean's own): what it was asked, how long, Stop — nothing to confirm.
  if (item.continued) {
    return row(
      <div class="bean-card bean-delegate bean-card--continued">
        <div class="bean-delegate-head">
          {/* Bean's own follow-up (#1132): which one of its budget, beside the instruction it sent. */}
          <span class="bean-delegate-title">
            {item.proposal.followUp ? `↻ following up (${item.proposal.followUp}/${FOLLOW_UP_MAX})` : "↻ continuing"}
          </span>
          {meta}
          {status}
        </div>
        <div class="bean-delegate-ask">{item.proposal.instruction}</div>
        {output}
        {error}
        {images}
        {links("Stop")}
      </div>
    );
  }

  if (!pending) {
    return row(
      <div class="bean-card bean-delegate">
        <div class="bean-delegate-head">
          <span class="bean-delegate-title">{item.proposal.skillName ?? "Background agent"}</span>
          {meta}
          {status}
        </div>
        {output}
        {error}
        {images}
        {item.state === "dismissed" || item.state === "expired" ? null : lostEdits(lost?.prompt, item.actedBy)}
        {granted ? <div class="bean-delegate-ask">Follow-ups continue this session without asking, until 30 minutes pass without one.</div> : null}
        {links("Cancel")}
      </div>
    );
  }

  return row(
    <div
      class="bean-card bean-delegate"
      onKeyDown={(e) => { if (e.key === "Escape" && onReturnFocus) { e.preventDefault(); onReturnFocus(); } }}
    >
      <div class="bean-delegate-head">
        <span class="bean-delegate-title">{item.proposal.skillName ?? "Delegate"}</span>
        <span class="bean-delegate-meta">background agent</span>
      </div>
      {task ? <div class="bean-delegate-task">{task}</div> : null}
      <div class="bean-card-chips">
        <ChipMenu
          chipLabel={<>project · {projectName}</>}
          chipClass={projectPath === "" ? "bean-chip-menu-trigger--dashed" : undefined}
        >
          {(close) => (
            <div class="bean-chip-menu-list">
              {projectOptions?.map((p) => (
                <button key={p.path} type="button" class="bean-chip-menu-row" onClick={() => { setProjectPath(p.path); close(); }}>
                  {projectPath === p.path ? "✓ " : ""}{p.name}
                </button>
              ))}
              <div class="bean-chip-menu-divider" />
              <button
                type="button"
                class="bean-chip-menu-row bean-chip-menu-row--no-project"
                onClick={() => { setProjectPath(""); close(); }}
              >
                {projectPath === "" ? "✓ " : ""}No project — scratch
              </button>
            </div>
          )}
        </ChipMenu>
        {cli ? (
          <>
            <ChipMenu chipLabel={<>{cli}</>}>
              {(close) => (
                <div class="bean-chip-menu-list">
                  {clis.map((c) => (
                    <button
                      key={c}
                      type="button"
                      class="bean-chip-menu-row"
                      onClick={() => {
                        setCliChoice(c);
                        // A pick the new CLI doesn't offer is cleared, not carried back on a later switch.
                        if (modelChoice && !models.some((m) => m.id === modelChoice && m.availableOn.includes(c))) {
                          setModelChoice(undefined);
                          setEffortChoice(undefined);
                        }
                        close();
                      }}
                    >
                      {cli === c ? "✓ " : ""}{c}
                    </button>
                  ))}
                </div>
              )}
            </ChipMenu>
            {cliModels.length > 0 ? (
              <ChipMenu chipLabel={<>{modelLabel}{effort ? ` · ${effortLabel(effort)}` : ""}</>}>
                {(close) => (
                  <ModelEffortMenu
                    models={cliModels}
                    cli={cli}
                    selectedModel={model}
                    selectedEffort={effort}
                    onPickModel={(id) => { setModelChoice(id); if (id !== model) setEffortChoice(undefined); }}
                    onPickEffort={(eff) => { setEffortChoice(eff); }}
                    close={close}
                  />
                )}
              </ChipMenu>
            ) : (
              <span class="bean-chip">{modelLabel}</span>
            )}
          </>
        ) : (
          <span class="bean-chip">no CLI enabled · Settings</span>
        )}
        {remote ? (
          <span class="bean-chip" title={without}>runs on {host}</span>
        ) : null}
        {browser ? <span class="bean-chip">🌐 {browserNote}</span> : null}
      </div>
      {editing ? (
        <textarea
          class="bean-card-prompt"
          aria-label="Prompt the agent gets"
          value={prompt}
          onInput={(e) => set({ prompt: (e.target as HTMLTextAreaElement).value })}
        />
      ) : null}
      {blockedLine(blocked)}
      <div class="bean-card-actions">
        <button
          type="button"
          class="bean-btn"
          ref={startRef}
          disabled={!cli || blocked !== undefined || confirming}
          onClick={start}
          // A held Enter (the one that sent the `/` command) must not press the new Start.
          onKeyDown={(e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
        >
          {cli ? STATE_LABEL.pending : "Enable a CLI in Settings"}
        </button>
        <button type="button" class="bean-delegate-link" disabled={confirming} onClick={() => { onDismiss(); onReturnFocus?.(); }}>Dismiss</button>
        {/* An edited prompt stays open: the card is what the user authorizes, so it shows what will run. */}
        {editing && prompt !== item.proposal.composedPrompt ? null : (
          <button type="button" class="bean-delegate-link" aria-expanded={editing} onClick={() => setEditing(!editing)}>
            {editing ? "Hide prompt" : "Edit prompt"}
          </button>
        )}
      </div>
    </div>
  );
}
