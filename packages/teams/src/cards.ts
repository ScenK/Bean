import type {
  ProposalCardInput, RunningCardInput, FinishedCardInput, NoteProposalCardInput, NoteResultCardInput,
  NoteArchiveProposalCardInput, NoteArchiveResultCardInput,
  ReminderCardInput,
  SkillProposalCardInput, SkillResultCardInput, CoordinationCardInput, SproutRunCardInput, SendCardInput, TodoProposalCardInput, TodoResultCardInput,
  RoutineProposalCardInput, RoutineResultCardInput,
  LiveSessionProposalCardInput, LiveSessionResultCardInput, CardBuilders,
} from "@bean/core";
import { BROWSER_SKILL_NOTE, DELEGATE_GRANT_LINE, FOLLOW_UP_MAX, SKILL_BROWSER_NOTES, continueLiveLine, finishedCardTitle, noContinueLine, noteChangeHeader, noteChangeRows, noteCutLine, todoCardLines, todoCardTitle, todoRunLabel, sproutRunLabel, sproutRunLines, coordinationActions, COORDINATION_WORDS, EXPIRED_LINE, EXPIRED_TITLE, OPEN_UNTIL } from "@bean/core";

/** The id of a line that's only true while its card can be answered: `expiredCard` drops it. Ids are
 * unique in a card, so number them. */
const openOnly = (n: number): { id: string } => ({ id: `open-only-${n}` });

/** Teams renders {{DATE()}}/{{TIME()}} in each viewer's timezone, in TextBlock text only (not a FactSet).
 * They need RFC 3339 with a `Z` and no milliseconds, so normalise whatever comes in. */
const localTime = (when: string | number): string => {
  const at = new Date(when).toISOString().replace(/\.\d{3}Z$/, "Z");
  return `{{DATE(${at}, SHORT)}} {{TIME(${at})}}`;
};

const SCHEMA = "http://adaptivecards.io/schemas/adaptive-card.json";

/** Confirm-first proposal: editable instruction, project/skill/cli/model ChoiceSets, Run/Cancel.
 * Input ids "instruction"/"projectPath"/"skillName"/"cli"/"model" come back merged into the Action.Submit data. */
export function proposalCard(input: ProposalCardInput): object {
  const modelChoices = input.models.filter((m) => m.availableOn.length > 0);
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: "Bean proposes a delegate run" },
      // Editable before Run; the value merges into the Run submit and core validates it.
      { type: "Input.Text", id: "instruction", label: "Prompt", isMultiline: true, isRequired: true, maxLength: 4000, value: input.instruction },
      // Merges into the Run submit; core accepts only a registered path or `__none__` (scratch).
      {
        type: "Input.ChoiceSet",
        id: "projectPath",
        label: "Project",
        value: input.projectPath,
        choices: [
          ...(input.scratch ? [{ title: "— no project (scratch workspace) —", value: "__none__" }] : []),
          ...input.projects.map((p) => ({ title: p.name, value: p.path })),
        ],
      },
      ...(input.skills.length > 0 ? [{
        type: "Input.ChoiceSet",
        id: "skillName",
        label: "Skill",
        value: input.skillName ?? "__none__",
        choices: [
          { title: "— no skill —", value: "__none__" },
          ...input.skills.map((s) => ({ title: s.browser ? `${s.name} — ${BROWSER_SKILL_NOTE}` : s.name, value: s.name })),
        ],
      }] : []),
      {
        type: "Input.ChoiceSet",
        id: "cli",
        label: "CLI",
        value: input.defaultCli,
        choices: input.clis.map((c) => ({ title: c, value: c })),
      },
      {
        type: "Input.ChoiceSet",
        id: "model",
        label: "Model",
        ...(input.defaultModel ? { value: input.defaultModel } : {}),
        choices: modelChoices.map((m) => ({ title: `${m.label} (${m.availableOn.join("/")})`, value: m.id })),
      },
      { type: "TextBlock", ...openOnly(1), text: DELEGATE_GRANT_LINE, wrap: true, isSubtle: true, size: "small" },
    ],
    actions: [
      {
        type: "Action.Submit",
        title: "Run",
        style: "positive",
        data: { beanAction: "confirm", proposalId: input.proposalId },
      },
      // associatedInputs "none": the required prompt input must not block Cancel.
      { type: "Action.Submit", title: "Cancel", associatedInputs: "none", data: { beanAction: "cancel-proposal", proposalId: input.proposalId } },
    ],
  };
}

export function runningCard(input: RunningCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      {
        type: "TextBlock", weight: "bolder", text: input.followUp
          ? `⏳ ↻ Following up (${input.followUp}/${FOLLOW_UP_MAX}) in ${input.projectName}…`
          : input.continued ? `⏳ ↻ Continuing in ${input.projectName}… (asked by ${input.startedBy})`
          : `⏳ Running in ${input.projectName}… (started by ${input.startedBy})`,
      },
      { type: "TextBlock", text: input.instruction, wrap: true, isSubtle: true },
      ...(input.tail ? [{ type: "TextBlock", text: input.tail, wrap: true }] : []),
    ],
    // No Cancel until the run has an id (a continuation's card is posted just before it starts).
    actions: input.runId ? [{ type: "Action.Submit", title: "Cancel run", data: { beanAction: "cancel-run", runId: input.runId } }] : [],
  };
}

// Display-only clamp for an instruction/prompt on a receipt card (#1002); the full text lives in
// the proposal and history.
const RECEIPT_TEXT_LIMIT = 1000;
const clampReceipt = (text: string): string => (text.length <= RECEIPT_TEXT_LIMIT ? text : text.slice(0, RECEIPT_TEXT_LIMIT - 1) + "…");

export function finishedCard(input: FinishedCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text: finishedCardTitle(input) },
      { type: "TextBlock", text: clampReceipt(input.instruction), wrap: true, isSubtle: true },
      ...sessionBlocks(input),
      ...(input.resume
        ? [{ type: "TextBlock", text: `Resume (${input.projectName}):` }, { type: "TextBlock", text: input.resume, fontType: "monospace", wrap: true }]
        : []),
      ...continueLiveNote(input),
    ],
    actions: continueLiveActions(input.resumeLiveId),
  };
}

// What the session was and where it stopped (#1002): agent (+ turns for a live session), last line.
function sessionBlocks(input: FinishedCardInput | LiveSessionResultCardInput, turns?: number): object[] {
  const facts = [
    ...(input.agent ? [{ title: "Agent", value: input.agent }] : []),
    { title: "Project", value: input.projectName },
    ...(turns !== undefined ? [{ title: "Turns", value: String(turns) }] : []),
  ];
  return [
    { type: "FactSet", facts },
    ...(input.lastLine ? [{ type: "TextBlock", text: `Last: ${input.lastLine}`, wrap: true }] : []),
  ];
}

// The button's one-line explanation, or why there is no button.
function continueLiveNote(input: FinishedCardInput | LiveSessionResultCardInput): object[] {
  const text = input.resumeLiveId ? continueLiveLine(input.agent) : input.noContinue ? noContinueLine(input.noContinue, input.agent) : undefined;
  return text ? [{ type: "TextBlock", text, wrap: true, isSubtle: true, size: "small" }] : [];
}

// "Continue live" on a finished delegate / ended live-session card; the session id rides the
// generic proposalId slot.
function continueLiveActions(sessionId: string | undefined): object[] {
  return sessionId ? [{ type: "Action.Submit", title: "Continue live", data: { beanAction: "resume-live", proposalId: sessionId } }] : [];
}

// TEAMS_NOTE_DIFF_*: one block per row keeps the card well under Teams' ~28 KB payload cap.
const TEAMS_NOTE_DIFF_CHARS = 4000;
const TEAMS_NOTE_DIFF_ROWS = 60;

/** An update of a note Bean read (#1429): its changed lines, not the body. RichTextBlock text is
 * never parsed as markdown, so a "- old" row stays a row, not a bullet. */
function noteChangeBlocks(change: NonNullable<NoteProposalCardInput["change"]>): object[] {
  const { rows, cut } = noteChangeRows(change, TEAMS_NOTE_DIFF_CHARS, TEAMS_NOTE_DIFF_ROWS);
  if (rows.length === 0 && cut === 0) return [{ type: "TextBlock", text: "No lines changed.", wrap: true, isSubtle: true }];
  return [
    ...rows.map((r, i) => ({
      type: "RichTextBlock", spacing: i === 0 ? "medium" : "none",
      inlines: [{ type: "TextRun", text: r, fontType: "monospace", color: r.startsWith("+") ? "good" : "attention" }],
    })),
    ...(cut > 0 ? [{ type: "TextBlock", text: noteCutLine(cut), wrap: true, isSubtle: true }] : []),
  ];
}

/** Confirm-first note draft: title, body (an update: target, versions and changed lines), project/general, Save/Cancel.
 * data ids come back merged into the Action.Submit payload as beanAction + proposalId. */
export function noteProposalCard(input: NoteProposalCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: input.updating ? "Bean proposes a note update" : "Bean proposes a note" },
      { type: "TextBlock", weight: "bolder", text: input.change ? noteChangeHeader(input.change, input.title) : input.title, wrap: true },
      {
        type: "FactSet",
        facts: [
          { title: "Note", value: input.projectName ?? "general" },
          ...(input.imageCount ? [{ title: "Images", value: `${input.imageCount} image(s) attached` }] : []),
        ],
      },
      ...(input.change ? noteChangeBlocks(input.change) : [{ type: "TextBlock", text: input.body, wrap: true }]),
    ],
    actions: [
      {
        type: "Action.Submit",
        title: input.updating ? "Update note" : "Save note",
        style: "positive",
        data: { beanAction: "save-note", proposalId: input.proposalId },
      },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-note", proposalId: input.proposalId } },
    ],
  };
}

export function noteResultCard(input: NoteResultCardInput): object {
  const { body, change } = input.draft ?? {};
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      {
        type: "TextBlock", weight: "bolder", wrap: true,
        text: input.outcome === "stale" ? "Note not updated — it changed since Bean read it"
          : input.outcome === "failed" ? "Note not saved" : `Note ${input.outcome} (by ${input.savedBy})`,
      },
      { type: "TextBlock", text: change ? noteChangeHeader(change, input.title) : input.title, wrap: true, isSubtle: true },
      ...(change ? noteChangeBlocks(change) : body ? [{ type: "TextBlock", text: body, wrap: true }] : []),
    ],
    actions: [],
  };
}

/** Confirm-first note archive: title, project, last update, first-line snippet, Archive/Cancel. */
export function noteArchiveProposalCard(input: NoteArchiveProposalCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: "Archive this note?" },
      { type: "TextBlock", text: input.title, weight: "bolder", wrap: true },
      ...(input.snippet ? [{ type: "TextBlock", text: input.snippet, wrap: true, isSubtle: true }] : []),
      {
        type: "FactSet",
        facts: [
          { title: "Note", value: input.projectName ?? "general" },
          { title: "Updated", value: input.updated.slice(0, 10) },
        ],
      },
    ],
    actions: [
      { type: "Action.Submit", title: "Archive", style: "destructive", data: { beanAction: "archive-note", proposalId: input.proposalId } },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-archive-note", proposalId: input.proposalId } },
    ],
  };
}

/** Archive receipt; Restore carries the note id. */
export function noteArchiveResultCard(input: NoteArchiveResultCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text: input.outcome === "failed" ? "Note not archived" : `Note archive ${input.outcome === "archived" ? "done" : "cancelled"} (by ${input.by})` },
      { type: "TextBlock", text: input.title, wrap: true, isSubtle: true },
    ],
    actions: input.outcome === "archived" && input.noteId
      ? [{ type: "Action.Submit", title: "Restore", data: { beanAction: "restore-note", proposalId: input.noteId } }]
      : [],
  };
}

/** Confirm-first todo draft: which routine's queue, the todo text, Queue/Cancel.
 * data ids come back merged into the Action.Submit payload as beanAction + proposalId. */
export function todoProposalCard(input: TodoProposalCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: todoCardTitle(input) },
      { type: "TextBlock", text: input.text, wrap: true },
      ...todoCardLines(input).map((text, i) => ({ type: "TextBlock", ...openOnly(i + 1), text, wrap: true, isSubtle: true })),
    ],
    actions: [
      ...(input.runNow ? [{ type: "Action.Submit", title: todoRunLabel(input), data: { beanAction: "run-todo", proposalId: input.proposalId } }] : []),
      {
        type: "Action.Submit",
        title: "Queue",
        style: "positive",
        data: { beanAction: "queue-todo", proposalId: input.proposalId },
      },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-todo", proposalId: input.proposalId } },
    ],
  };
}

/** Sprout-run confirm card (#636), same contents as the desktop one; `result` set = tapped or
 * cancelled, shown in place with no actions. */
export function sproutRunCard({ proposalId, plan, result }: SproutRunCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: `Sprout "${plan.routine}"`, wrap: true },
      { type: "TextBlock", text: plan.actionLine, wrap: true },
      ...sproutRunLines(plan).map((text) => ({ type: "TextBlock", text, wrap: true })),
      { type: "TextBlock", text: `Results go to ${plan.resultsTo}`, wrap: true, isSubtle: true },
      ...(plan.paused ? [{ type: "TextBlock", text: "On demand · runs once", wrap: true, isSubtle: true }] : []),
      ...(result !== undefined ? [{ type: "TextBlock", weight: "bolder", text: result, wrap: true }] : []),
    ],
    actions: result !== undefined ? [] : [
      {
        type: "Action.Submit",
        title: sproutRunLabel(plan),
        style: "positive",
        data: { beanAction: "run-sprout", proposalId },
      },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-sprout", proposalId } },
    ],
  };
}

/** The owner-DM signal / group-pause card (#1673). */
export function coordinationCard({ card, result }: CoordinationCardInput): object {
  const { confirm, cancel } = coordinationActions(card);
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: card.title, wrap: true },
      { type: "TextBlock", text: card.change, wrap: true },
      ...card.lines.map((text) => ({ type: "TextBlock", text, wrap: true, isSubtle: true })),
      ...(result !== undefined ? [{ type: "TextBlock", weight: "bolder", text: result, wrap: true }] : []),
    ],
    actions: result !== undefined ? [] : [
      { type: "Action.Submit", title: COORDINATION_WORDS[card.action].verb, style: "positive", data: { beanAction: confirm, proposalId: card.id } },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: cancel, proposalId: card.id } },
    ],
  };
}

/** Owner-DM send card (#689). The ChoiceSet's value (an opaque option id) merges into the Send
 * submit as `destination`; core re-checks it against the proposal. Cancel submits no inputs. */
export function sendCard({ proposalId, body, options, pick, result }: SendCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: "Send a message", wrap: true },
      { type: "TextBlock", text: body, wrap: true },
      ...(result !== undefined ? [{ type: "TextBlock", weight: "bolder", text: result, wrap: true }] : [{
        type: "Input.ChoiceSet",
        id: "destination",
        label: "Destination",
        isRequired: true,
        errorMessage: "Pick a destination",
        placeholder: "Pick a destination",
        ...(pick ? { value: pick } : {}),
        choices: options.map((o) => ({ title: o.detail ? `${o.label} — ${o.detail}` : o.label, value: o.id })),
      }]),
      { type: "TextBlock", ...openOnly(1), text: "Posts as Bean · Missing one? Name it in Bean's Settings → ChatOps.", wrap: true, isSubtle: true },
    ],
    actions: result !== undefined ? [] : [
      { type: "Action.Submit", title: "Send", style: "positive", data: { beanAction: "send-confirm", proposalId } },
      { type: "Action.Submit", title: "Cancel", associatedInputs: "none", data: { beanAction: "send-cancel", proposalId } },
    ],
  };
}

export function todoResultCard(input: TodoResultCardInput): object {
  const text = input.outcome === "queued"
    ? `Queued by ${input.queuedBy}`
    : input.outcome === "failed" ? "Todo not queued" : "Cancelled";
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text },
      { type: "TextBlock", text: input.routine, wrap: true, isSubtle: true },
      ...(input.text ? [{ type: "TextBlock", text: input.text, wrap: true }] : []),
      ...(input.note ? [{ type: "TextBlock", text: input.note, wrap: true }] : []),
    ],
    actions: [],
  };
}

/** Confirm-first skill draft: name, full markdown body, Save/Cancel.
 * data comes back merged into the Action.Submit payload as beanAction + proposalId. */
export function skillProposalCard(input: SkillProposalCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", text: input.updating ? "Bean proposes a skill update" : "Bean proposes a new skill" },
      { type: "FactSet", facts: [{ title: "Skill", value: input.updating ? `${input.name} (replaces existing)` : input.name }] },
      ...(input.browser ? [{ type: "TextBlock", text: SKILL_BROWSER_NOTES[input.browser], wrap: true, weight: "bolder" }] : []),
      { type: "TextBlock", text: input.body, wrap: true, fontType: "monospace" },
    ],
    actions: [
      {
        type: "Action.Submit",
        title: input.updating ? "Update skill" : "Save skill",
        style: "positive",
        data: { beanAction: "save-skill", proposalId: input.proposalId },
      },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-skill", proposalId: input.proposalId } },
    ],
  };
}

export function skillResultCard(input: SkillResultCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text: input.outcome === "failed" ? "Skill not saved" : `Skill ${input.outcome} (by ${input.savedBy})` },
      { type: "TextBlock", text: input.name, wrap: true, isSubtle: true },
      ...(input.body ? [{ type: "TextBlock", text: input.body, wrap: true, fontType: "monospace" }] : []),
    ],
    actions: [],
  };
}

// Mobile-first: When / Steps / Sends to as a FactSet; the toggle title shows the CURRENT state.
// An invalid draft shows the reason and has nothing to tap.
export function routineProposalCard(input: RoutineProposalCardInput): object {
  const id = input.proposalId;
  const cancel = { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-routine", proposalId: id } };
  const facts = [
    { title: "When", value: input.schedule },
    { title: "Steps", value: input.steps.join("\n") || "None — it only notifies" },
    { title: "Sends to", value: input.sinks.join("\n") },
    ...(input.todoNote ? [{ title: "Todos", value: input.todoNote }] : []),
  ];
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", size: "medium", weight: "bolder", wrap: true, text: input.updating ? `Bean proposes replacing sprout ${input.name}` : `Bean proposes sprout ${input.name}` },
      ...(input.description ? [{ type: "TextBlock", text: input.description, wrap: true }] : []),
      ...(input.problem
        ? [{ type: "TextBlock", text: `Can't save: ${input.problem}`, wrap: true, color: "attention" }]
        : [
            // The lines come escaped for markdown, which a TextBlock parses; a blank line is its line break.
            ...(input.changes ? [
              { type: "TextBlock", text: "What changes", weight: "bolder", wrap: true },
              { type: "TextBlock", text: input.changes.join("\n").replaceAll("\n", "\n\n"), wrap: true, spacing: "small" },
            ] : []),
            { type: "FactSet", facts },
            ...(input.warnings ?? []).map((w) => ({ type: "TextBlock", text: `Heads up: ${w}`, wrap: true, color: "warning" })),
            ...(input.ownerEnables ? [{ type: "TextBlock", text: `Starts off — ${input.ownerEnables} turns it on.`, wrap: true, isSubtle: true }] : []),
          ]),
    ],
    // A non-owner's draft: no toggle (it always saves off).
    actions: input.problem ? [] : input.ownerEnables ? [
      { type: "Action.Submit", title: "Save draft", style: "positive", data: { beanAction: "save-routine", proposalId: id } },
      cancel,
    ] : [
      { type: "Action.Submit", title: input.enabled ? "Enabled: on" : "Enabled: off", data: { beanAction: "toggle-routine", proposalId: id } },
      { type: "Action.Submit", title: input.updating ? "Replace sprout" : "Save sprout", style: "positive", data: { beanAction: "save-routine", proposalId: id } },
      cancel,
    ],
  };
}

export function routineResultCard(input: RoutineResultCardInput): object {
  const title = input.outcome === "saved"
    ? `Sprout saved (by ${input.by}) — ${input.enabled ? "on" : "off"}`
    : input.outcome === "failed" ? "Sprout not saved" : `Sprout cancelled (by ${input.by})`;
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text: title, wrap: true },
      { type: "TextBlock", text: input.problem ? `${input.name}: ${input.problem}` : input.name, wrap: true, isSubtle: true },
    ],
    actions: [],
  };
}

/** Receipt for a set_reminder. */
export function reminderCard(input: ReminderCardInput): object {
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      { type: "TextBlock", weight: "bolder", text: input.schedule ? "⏰ Repeating reminder set" : "⏰ Reminder set" },
      { type: "TextBlock", text: input.text, wrap: true },
      ...(input.schedule ? [{ type: "TextBlock", text: `Repeats: ${input.schedule}`, isSubtle: true, wrap: true }] : []),
      { type: "TextBlock", text: `${input.schedule ? "Next" : "When"}: ${localTime(input.at)}`, isSubtle: true, wrap: true },
    ],
    actions: [{ type: "Action.Submit", title: input.schedule ? "Stop repeating" : "Cancel", data: { beanAction: "cancel-reminder", proposalId: input.reminderId } }],
  };
}

// Input ids (projectPath/model/skillName/cli/steering/instruction) come back merged into the
// Start Action.Submit data — the Teams-native counterpart to Discord's per-select interactions.
export function liveSessionProposalCard(input: LiveSessionProposalCardInput): object {
  const steering = input.steering ?? "restricted";
  const projectPicker = {
    type: "Input.ChoiceSet", id: "projectPath", label: "Project",
    // value must be the path (what start-live applies); default to the named project's path.
    value: input.projects.find((p) => p.name === input.projectName)?.path ?? input.projectName,
    choices: input.projects.map((p) => ({ title: p.name, value: p.path })),
  };
  // A resumed session's project is locked (core ignores a submitted projectPath): no picker. It has
  // no opening turn either, so no prompt or skill: the chat's first message opens it.
  const resuming = input.continues !== undefined;
  const body: object[] = [
    { type: "TextBlock", text: resuming ? "Bean proposes continuing a session live" : "Bean proposes a live agent session", weight: "Bolder" },
    ...(resuming ? [{ type: "FactSet", facts: [
      { title: "Continues", value: input.continues }, { title: "Project", value: input.projectName },
      ...(input.agent ? [{ title: "Agent", value: input.agent }] : []),
    ] }] : []),
    resuming
      ? { type: "TextBlock", ...openOnly(1), text: "Picks up where it left off on your next message here — nothing runs until then.", wrap: true }
      : { type: "Input.Text", id: "instruction", label: "Prompt", isMultiline: true, value: input.instruction },
    ...(resuming ? [] : [projectPicker]),
  ];
  if (input.skills.length > 0 && !resuming) {
    body.push({
      type: "Input.ChoiceSet", id: "skillName", label: "Skill (optional)", value: input.skillName ?? "__none__",
      choices: [{ title: "— no skill —", value: "__none__" }, ...input.skills.map((s) => ({ title: s.name, value: s.name }))],
    });
  }
  if (input.clis.length > 0) {
    body.push({
      type: "Input.ChoiceSet", id: "cli", label: "CLI", value: input.cli,
      choices: input.clis.map((c) => ({ title: c, value: c })),
    });
  }
  // No re-render on a CLI pick here, so every live CLI's models are listed (tagged when only one
  // offers it); Start resolves the pick within the chosen CLI, else that CLI's own default.
  if (input.models.length > 0) {
    const tagged = new Set(input.models.flatMap((m) => m.availableOn)).size > 1;
    body.push({
      type: "Input.ChoiceSet", id: "model", label: "Model (optional)", ...(input.model ? { value: input.model } : {}),
      choices: input.models.map((m) => ({
        title: tagged && m.availableOn.length === 1 ? `${m.label} (${m.availableOn[0]})` : m.label, value: m.id,
      })),
    });
  }
  body.push({
    type: "Input.ChoiceSet", id: "steering", label: "Who can steer", value: steering,
    choices: [
      { title: "Restricted (only you + co-drivers)", value: "restricted" },
      { title: "War-room (anyone in this chat)", value: "open" },
    ],
  });
  return {
    $schema: SCHEMA,
    type: "AdaptiveCard", version: "1.4",
    body,
    actions: [
      { type: "Action.Submit", title: "Start session", style: "positive", data: { beanAction: "start-live", proposalId: input.proposalId } },
      { type: "Action.Submit", title: "Cancel", data: { beanAction: "cancel-live", proposalId: input.proposalId }, associatedInputs: "none" },
    ],
  };
}

export function liveSessionResultCard(input: LiveSessionResultCardInput): object {
  const text = input.outcome === "started"
    ? `Live session started in ${input.projectName} (by ${input.startedBy})`
    : input.outcome === "cancelled"
      ? `Live session cancelled (by ${input.startedBy})`
      : input.outcome === "failed" ? `Live session not started in ${input.projectName}`
      : `Live session in ${input.projectName} ended`;
  return {
    type: "AdaptiveCard", version: "1.4",
    body: [
      { type: "TextBlock", text, weight: "Bolder" },
      ...(input.prompt ? [{ type: "TextBlock", text: clampReceipt(input.prompt), wrap: true }] : []),
      ...(input.outcome === "ended" ? [...sessionBlocks(input, input.turns), ...continueLiveNote(input)] : []),
    ],
    ...(input.outcome === "ended" && input.resumeLiveId ? { actions: continueLiveActions(input.resumeLiveId) } : {}),
  };
}

export function withDeadline(card: object, expiresAt: number): object {
  const { body = [], ...rest } = card as { body?: object[] };
  return { ...rest, body: [...body, { type: "TextBlock", id: "open-only-deadline", text: `${OPEN_UNTIL} ${localTime(expiresAt)}`, isSubtle: true, wrap: true }] };
}

/** Any confirm card, expired: no actions or pickers, the prompt input as plain text (`prompt`, else what it was posted with). */
export function expiredCard(card: object, lastLine = EXPIRED_LINE, prompt?: string): object {
  const { actions: _, body: [title, ...rest] = [], ...frame } =
    card as { actions?: object[]; body?: { type: string; id?: string; text?: string; value?: string }[] };
  if (!title || title.text?.startsWith(EXPIRED_TITLE)) return card;
  return {
    ...frame,
    body: [
      { ...title, text: EXPIRED_TITLE + (title.text ?? ""), wrap: true },
      ...rest.flatMap((b): object[] => {
        if (b.type === "Input.ChoiceSet" || b.id?.startsWith("open-only")) return [];
        if (b.type === "Input.Text") {
          const text = (b.id === "instruction" ? prompt : undefined) ?? b.value;
          return text ? [{ type: "TextBlock", text, wrap: true }] : [];
        }
        return [b];
      }),
      { type: "TextBlock", text: lastLine, wrap: true, isSubtle: true },
    ],
  };
}

export const teamsCards: CardBuilders = {
  expiredCard, withDeadline,
  proposalCard, runningCard, finishedCard, noteProposalCard, noteResultCard, noteArchiveProposalCard, noteArchiveResultCard, reminderCard,
  skillProposalCard, skillResultCard, todoProposalCard, todoResultCard, sproutRunCard, coordinationCard, sendCard, routineProposalCard, routineResultCard,
  liveSessionProposalCard, liveSessionResultCard,
};
