import type {
  CardBuilders, FinishedCardInput, ReminderCardInput,
  NoteProposalCardInput, NoteResultCardInput, NoteArchiveProposalCardInput, NoteArchiveResultCardInput, ProposalCardInput, RunningCardInput,
  SkillProposalCardInput, SkillResultCardInput, RoutineProposalCardInput, RoutineResultCardInput, CoordinationCardInput, SproutRunCardInput, SendCardInput, TodoProposalCardInput, TodoResultCardInput,
  LiveSessionProposalCardInput, LiveSessionResultCardInput, CliName,
} from "@bean/core";
import { BROWSER_SKILL_NOTE, DELEGATE_GRANT_LINE, FOLLOW_UP_MAX, SKILL_BROWSER_NOTES, continueLiveLine, finishedCardTitle, noContinueLine, noteChangeHeader, noteChangeRows, noteCutLine, todoCardLines, todoCardTitle, todoRunLabel, sproutRunLabel, sproutRunLines, coordinationActions, COORDINATION_WORDS, EXPIRED_LINE, EXPIRED_TITLE, OPEN_UNTIL } from "@bean/core";

// Raw Discord API component payloads (type 1 = action row, 2 = button, 3 = string select).
// Plain JSON keeps the builders pure/testable and discord.js accepts them directly.
const BUTTON = 2;
const STRING_SELECT = 3;
const row = (components: object[]): object => ({ type: 1, components });

// The skill dropdown shared by the delegate and live-session cards. Discord caps a select at
// 25 options with values ≤ 100 chars, so an over-long name is dropped (an invalid value would
// reject the whole payload) and the picked skill is hoisted to the front — truncation must
// never drop the option the card defaults to. "__none__" is the no-skill sentinel: double
// underscores so it can't collide with a real kebab-case skill name.
function skillSelectRows(customId: string, skills: { name: string; browser?: boolean }[], skillName?: string): object[] {
  const selectable = skills.filter((s) => s.name.length <= 100);
  const options = [
    ...selectable.filter((s) => s.name === skillName),
    ...selectable.filter((s) => s.name !== skillName),
  ].slice(0, 24);
  if (options.length === 0) return [];
  return [row([{
    type: STRING_SELECT,
    custom_id: customId,
    placeholder: "Skill (optional)",
    options: [
      { label: "— no skill —", value: "__none__", default: !skillName },
      ...options.map((s) => ({
        label: s.name, value: s.name, default: s.name === skillName,
        ...(s.browser ? { description: BROWSER_SKILL_NOTE } : {}),
      })),
    ],
  }])];
}

// Discord rejects an embed whose description exceeds 4096 chars. The delegate cards show the
// model-written instruction there, so clamp the *display* only — the stored instruction runs in full.
const EMBED_DESC_LIMIT = 4096;
function clampInstruction(instruction: string): string {
  return instruction.length <= EMBED_DESC_LIMIT ? instruction : instruction.slice(0, EMBED_DESC_LIMIT - 1) + "…";
}

function proposalCard(input: ProposalCardInput): object {
  const cliSelect = {
    type: STRING_SELECT,
    custom_id: `bean:cli:${input.proposalId}`,
    placeholder: "CLI",
    options: input.clis.map((c) => ({ label: c, value: c, default: c === input.defaultCli })),
  };
  // Discord: 1–25 options, label ≤ 100 chars. The default is hoisted so the cap can't drop it.
  const usable = input.models.filter((m) => m.availableOn.length > 0);
  const modelOptions = [
    ...usable.filter((m) => m.id === input.defaultModel),
    ...usable.filter((m) => m.id !== input.defaultModel),
  ].slice(0, 25).map((m) => ({
    label: `${m.label} (${m.availableOn.join("/")})`.slice(0, 100),
    value: m.id,
    default: m.id === input.defaultModel,
  }));
  const modelRows = modelOptions.length > 0
    ? [row([{ type: STRING_SELECT, custom_id: `bean:model:${input.proposalId}`, placeholder: "Model", options: modelOptions }])]
    : [];
  const skillRows = skillSelectRows(`bean:skill:${input.proposalId}`, input.skills, input.skillName);
  // Same caps as skillSelectRows: values ≤ 100 chars (a longer path gets no option), ≤ 25
  // options, the picked project hoisted so truncation can't drop the default.
  const selectable = input.projects
    .filter((p) => p.path.length <= 100)
    .map((p) => ({ label: p.name.slice(0, 100), value: p.path }));
  const projectOptions = [
    ...(input.scratch ? [{ label: "— no project (scratch) —", value: "__none__" }] : []),
    ...selectable.filter((o) => o.value === input.projectPath),
    ...selectable.filter((o) => o.value !== input.projectPath),
  ].slice(0, 25).map((o) => ({ ...o, default: o.value === input.projectPath }));
  const projectRows = projectOptions.length > 0
    ? [row([{ type: STRING_SELECT, custom_id: `bean:project:${input.proposalId}`, placeholder: "Project", options: projectOptions }])]
    : [];
  const buttons = [
    { type: BUTTON, style: 2, label: "Edit prompt", custom_id: `bean:delegate-edit:${input.proposalId}` },
    { type: BUTTON, style: 3, label: "Run", custom_id: `bean:confirm:${input.proposalId}` },
    { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-proposal:${input.proposalId}` },
  ];
  return {
    embeds: [{
      title: "Bean proposes a delegate run",
      description: clampInstruction(input.instruction),
      footer: { text: DELEGATE_GRANT_LINE },
    }],
    // Discord caps a message at 5 action rows: project, skill, cli, model, buttons (the live card's order).
    components: [...projectRows, ...skillRows, row([cliSelect]), ...modelRows, row(buttons)],
  };
}

// Discord rejects an embed field value over 1024 chars. The tail is often a delegate's whole
// final answer, and a rejected edit used to crash the bot mid-run — keep only the newest end.
const FIELD_VALUE_LIMIT = 1024;
function clampField(text: string, max = FIELD_VALUE_LIMIT): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}
// Plain text (the tail is the agent's prose, see proseOnly), so markdown renders.
function clampTail(tail: string): string {
  return tail.length <= FIELD_VALUE_LIMIT ? tail : "…" + tail.slice(-(FIELD_VALUE_LIMIT - 1));
}

function runningCard(input: RunningCardInput): object {
  return {
    embeds: [{
      title: input.followUp
        ? `⏳ ↻ Following up (${input.followUp}/${FOLLOW_UP_MAX}) in ${input.projectName}…`
        : input.continued ? `⏳ ↻ Continuing in ${input.projectName}… (asked by ${input.startedBy})`
        : `⏳ Running in ${input.projectName}… (started by ${input.startedBy})`,
      description: clampInstruction(input.instruction),
      ...(input.tail ? { fields: [{ name: "Progress", value: clampTail(input.tail) }] } : {}),
    }],
    // cancel-run carries the run id in the customId's id slot (self-contained, no adapter state);
    // none until the run has one (a continuation's card is posted just before it starts).
    components: input.runId
      ? [row([{ type: BUTTON, style: 4, label: "Cancel run", custom_id: `bean:cancel-run:${input.runId}` }])]
      : [],
  };
}

// "Continue live" carries the session id in its custom_id — offered only when it fits Discord's
// 100-char cap (a truncated id would resume nothing); otherwise the footer says why not.
function continueLive(input: FinishedCardInput | LiveSessionResultCardInput): { footer?: { text: string }; components: object[] } {
  const customId = `bean:resume-live:${input.resumeLiveId}`;
  if (input.resumeLiveId && customId.length <= 100) {
    return {
      footer: { text: continueLiveLine(input.agent) },
      components: [row([{ type: BUTTON, style: 1, label: "Continue live", custom_id: customId }])],
    };
  }
  const reason = input.resumeLiveId ? "surface" : input.noContinue;
  return { ...(reason ? { footer: { text: noContinueLine(reason, input.agent) } } : {}), components: [] };
}

// What the run was and where it stopped (#1002): agent, last line — the project and outcome ride the title.
function sessionFields(input: FinishedCardInput | LiveSessionResultCardInput, turns?: number): object[] {
  return [
    ...(input.agent ? [{ name: "Agent", value: input.agent, inline: true }] : []),
    ...(turns !== undefined ? [{ name: "Turns", value: String(turns), inline: true }] : []),
    ...(input.lastLine ? [{ name: "Last", value: clampTail(input.lastLine) }] : []),
  ];
}

function finishedCard(input: FinishedCardInput): object {
  const { footer, components } = continueLive(input);
  const fields = [
    ...sessionFields(input),
    ...(input.resume ? [{ name: `Resume (${input.projectName})`, value: `\`${input.resume}\`` }] : []),
  ];
  return {
    embeds: [{
      title: finishedCardTitle(input),
      description: clampInstruction(input.instruction),
      ...(fields.length ? { fields } : {}),
      ...(footer ? { footer } : {}),
    }],
    components,
  };
}

// noteDescription's cut notice on a failed card: nothing was saved.
const SHORTENED = "\n\n…(shortened to fit; the draft wasn't saved)";

// A long-but-valid note would likewise drop the whole Save/Cancel card. Clamp the *display*
// only — NoteProposalStore keeps the full draft, so Save still writes every character.
function noteDescription(title: string, body: string, suffix = "\n\n…(preview cut to fit; saving keeps all of it)"): string {
  const full = `**${title}**\n\n${body}`;
  if (full.length <= EMBED_DESC_LIMIT) return full;
  return full.slice(0, EMBED_DESC_LIMIT - suffix.length) + suffix;
}

// An update of a note Bean read (#1429): its name, versions and the changed lines, not the body —
// the diff is what the owner checks, and a clamped body could hide a dropped line.
function noteChangeDescription(title: string, change: NonNullable<NoteProposalCardInput["change"]>): string {
  const header = `**${noteChangeHeader(change, title)}**`;
  const open = "\n\n```diff\n";
  const close = "\n```";
  // Reserve the fences and the longest cut notice; a zero-width space keeps a ``` inside a line
  // from closing the code block, and is budgeted as sent.
  const budget = EMBED_DESC_LIMIT - header.length - open.length - close.length - noteCutLine(Number.MAX_SAFE_INTEGER).length - 1;
  const { rows, cut } = noteChangeRows(change, budget, Infinity, (r) => r.replaceAll("```", "`\u200b``"));
  const diff = rows.length > 0 ? open + rows.join("\n") + close : cut > 0 ? "" : "\n\nNo lines changed.";
  return header + diff + (cut > 0 ? `\n${noteCutLine(cut)}` : "");
}

function noteProposalCard(input: NoteProposalCardInput): object {
  return {
    embeds: [{
      title: input.updating ? "Bean proposes a note update" : "Bean proposes a note",
      description: input.change ? noteChangeDescription(input.title, input.change) : noteDescription(input.title, input.body),
      fields: [
        { name: "Note", value: input.projectName ?? "general", inline: true },
        ...(input.imageCount ? [{ name: "Images", value: `${input.imageCount} image(s) attached`, inline: true }] : []),
      ],
    }],
    components: [row([
      { type: BUTTON, style: 3, label: input.updating ? "Update note" : "Save note", custom_id: `bean:save-note:${input.proposalId}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-note:${input.proposalId}` },
    ])],
  };
}

function noteResultCard(input: NoteResultCardInput): object {
  if (input.outcome === "failed") {
    const { body = "", change } = input.draft ?? {};
    return {
      embeds: [{ title: "Note not saved", description: change ? noteChangeDescription(input.title, change) : noteDescription(input.title, body, SHORTENED) }],
      components: [],
    };
  }
  return {
    embeds: [{
      title: input.outcome === "stale" ? "Note not updated — it changed since Bean read it" : `Note ${input.outcome} (by ${input.savedBy})`,
      description: input.title,
    }],
    components: [],
  };
}

function todoProposalCard(input: TodoProposalCardInput): object {
  const lines = todoCardLines(input);
  return {
    embeds: [{
      title: todoCardTitle(input),
      description: input.text,
      ...(lines.length ? { footer: { text: lines.join(" · ") } } : {}),
    }],
    components: [row([
      ...(input.runNow ? [{ type: BUTTON, style: 1, label: todoRunLabel(input), custom_id: `bean:run-todo:${input.proposalId}` }] : []),
      { type: BUTTON, style: 3, label: "Queue", custom_id: `bean:queue-todo:${input.proposalId}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-todo:${input.proposalId}` },
    ])],
  };
}

// Owner-DM send card (#689). The select carries opaque option ids; core keeps the ids' rows and
// re-checks the pick on Send. Discord caps a select at 25 options, so the pick (ordered first by
// core) plus the next 24 fit; label/description cap at 100 chars.
export function sendCard({ proposalId, body, options, pick, result }: SendCardInput): object {
  const embed = {
    title: "Send a message",
    description: clampInstruction(body),
    ...(result !== undefined ? { fields: [{ name: "Result", value: clampField(result) }] } : {}),
    footer: { text: "Posts as Bean · Missing one? Name it in Bean's Settings → ChatOps." },
  };
  if (result !== undefined) return { embeds: [embed], components: [] };
  const shown = [...options.filter((o) => o.id === pick), ...options.filter((o) => o.id !== pick)].slice(0, 25);
  return {
    embeds: [embed],
    components: [
      row([{
        type: STRING_SELECT, custom_id: `bean:send-pick:${proposalId}`, placeholder: "Pick a destination",
        options: shown.map((o) => ({
          label: o.label.slice(0, 100), value: o.id, default: o.id === pick, ...(o.detail ? { description: o.detail.slice(0, 100) } : {}),
        })),
      }]),
      row([
        { type: BUTTON, style: 3, label: "Send", custom_id: `bean:send-confirm:${proposalId}` },
        { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:send-cancel:${proposalId}` },
      ]),
    ],
  };
}

function todoResultCard(input: TodoResultCardInput): object {
  if (input.outcome === "failed") {
    return { embeds: [{ title: `Todo not queued on "${input.routine}"`, description: clampInstruction(input.text ?? "") }], components: [] };
  }
  const title = input.outcome === "queued" ? `Queued by ${input.queuedBy}` : "Cancelled";
  return { embeds: [{ title, description: input.note ? `${input.routine}\n${input.note}` : input.routine }], components: [] };
}

// Same contents as the desktop card; once tapped (`result` set) it shows the outcome and no buttons.
function sproutRunCard({ proposalId, plan, result }: SproutRunCardInput): object {
  const fields = [
    ...sproutRunLines(plan).map((line) => ({ name: "Note", value: clampField(line) })),
    { name: "Results go to", value: clampField(plan.resultsTo) },
    ...(plan.paused ? [{ name: "On demand", value: plan.once ? "Runs once — no schedule" : "Runs once now — no schedule" }] : []),
    ...(result !== undefined ? [{ name: "Result", value: clampField(result) }] : []),
  ];
  return {
    // 1000, not 4096: Discord also caps a whole embed at 6000 chars, and the fields take up to ~4.2k.
    embeds: [{ title: `Sprout "${plan.routine}"`.slice(0, 256), description: clampField(plan.actionLine, 1000), fields }],
    components: result !== undefined ? [] : [row([
      { type: BUTTON, style: 3, label: sproutRunLabel(plan), custom_id: `bean:run-sprout:${proposalId}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-sprout:${proposalId}` },
    ])],
  };
}

/** The owner-DM signal / group-pause card (#1673). */
function coordinationCard({ card, result }: CoordinationCardInput): object {
  const { confirm, cancel } = coordinationActions(card);
  return {
    embeds: [{
      title: card.title.slice(0, 256), description: clampInstruction([card.change, ...card.lines.map((l) => `- ${l}`)].join("\n")),
      ...(result !== undefined ? { fields: [{ name: "Result", value: clampField(result) }] } : {}),
    }],
    components: result !== undefined ? [] : [row([
      { type: BUTTON, style: 3, label: COORDINATION_WORDS[card.action].verb, custom_id: `bean:${confirm}:${card.id}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:${cancel}:${card.id}` },
    ])],
  };
}

const skillBlock = (body: string): string => `\`\`\`markdown\n${body}\n\`\`\``;

function skillProposalCard(input: SkillProposalCardInput): object {
  return {
    embeds: [{
      title: input.updating ? "Bean proposes a skill update" : "Bean proposes a new skill",
      description: noteDescription(input.name, skillBlock(input.body)),
      fields: [
        { name: "Skill", value: input.updating ? `${input.name} (replaces existing)` : input.name, inline: true },
        ...(input.browser ? [{ name: "Browser", value: SKILL_BROWSER_NOTES[input.browser], inline: true }] : []),
      ],
    }],
    components: [row([
      { type: BUTTON, style: 3, label: input.updating ? "Update skill" : "Save skill", custom_id: `bean:save-skill:${input.proposalId}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-skill:${input.proposalId}` },
    ])],
  };
}

function skillResultCard(input: SkillResultCardInput): object {
  if (input.outcome === "failed") {
    return { embeds: [{ title: "Skill not saved", description: noteDescription(input.name, skillBlock(input.body ?? ""), SHORTENED) }], components: [] };
  }
  return {
    embeds: [{ title: `Skill ${input.outcome} (by ${input.savedBy})`, description: input.name }],
    components: [],
  };
}

// Mobile-first: schedule, steps and destinations as short fields; the toggle label shows the
// CURRENT state. An invalid draft shows the reason and has nothing to tap.
function routineProposalCard(input: RoutineProposalCardInput): object {
  const id = input.proposalId;
  // The embed's 6,000 characters also hold What changes (up to 1,000) and the deadline, so these texts get less.
  const small = 300;
  const fields = input.problem
    ? [{ name: "Can't save", value: clampField(input.problem) }]
    : [
        ...(input.changes ? [{ name: "What changes", value: clampField(input.changes.join("\n")) }] : []),
        { name: "When", value: clampField(input.schedule) },
        { name: "Steps", value: clampField(input.steps.join("\n") || "None — it only notifies") },
        { name: "Sends to", value: clampField(input.sinks.join("\n")) },
        ...(input.todoNote ? [{ name: "Todos", value: clampField(input.todoNote, small) }] : []),
        ...(input.warnings?.length ? [{ name: "Heads up", value: clampField(input.warnings.join("\n"), small) }] : []),
        ...(input.ownerEnables ? [{ name: "Starts off", value: clampField(`${input.ownerEnables} turns it on.`, small) }] : []),
      ];
  return {
    embeds: [{
      title: (input.updating ? `Bean proposes replacing sprout ${input.name}` : `Bean proposes sprout ${input.name}`).slice(0, 256),
      // 1000, not 4096: Discord also caps a whole embed at 6000 chars, and the fields take up to ~3.2k.
      ...(input.description ? { description: input.changes ? clampField(input.description, 600) : input.description.slice(0, 1000) } : {}),
      fields,
    }],
    // A non-owner's draft: no toggle (it always saves off).
    components: input.problem ? [] : [row(input.ownerEnables ? [
          { type: BUTTON, style: 3, label: "Save draft", custom_id: `bean:save-routine:${id}` },
          { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-routine:${id}` },
        ] : [
          { type: BUTTON, style: 2, label: input.enabled ? "Enabled: on" : "Enabled: off", custom_id: `bean:toggle-routine:${id}` },
          { type: BUTTON, style: 3, label: input.updating ? "Replace sprout" : "Save sprout", custom_id: `bean:save-routine:${id}` },
          { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-routine:${id}` },
        ])],
  };
}

function routineResultCard(input: RoutineResultCardInput): object {
  const title = input.outcome === "saved"
    ? `Sprout saved (by ${input.by}) — ${input.enabled ? "on" : "off"}`
    : input.outcome === "failed" ? "Sprout not saved" : `Sprout cancelled (by ${input.by})`;
  return {
    embeds: [{ title: title.slice(0, 256), description: input.problem ? `${input.name}: ${input.problem}`.slice(0, 4096) : input.name }],
    components: [],
  };
}

function noteArchiveProposalCard(input: NoteArchiveProposalCardInput): object {
  return {
    embeds: [{
      title: "Archive this note?",
      description: noteDescription(input.title, input.snippet),
      fields: [
        { name: "Note", value: input.projectName ?? "general", inline: true },
        { name: "Updated", value: `<t:${Math.floor(Date.parse(input.updated) / 1000)}:D>`, inline: true },
      ],
    }],
    components: [row([
      { type: BUTTON, style: 4, label: "Archive", custom_id: `bean:archive-note:${input.proposalId}` },
      { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-archive-note:${input.proposalId}` },
    ])],
  };
}

// Restore carries the note id in its custom_id — rendered only when it fits Discord's 100-char
// cap (a UUID is ~55; a long legacy title-derived slug would restore nothing if truncated).
function noteArchiveResultCard(input: NoteArchiveResultCardInput): object {
  const customId = `bean:restore-note:${input.noteId}`;
  return {
    embeds: [{
      title: input.outcome === "failed" ? "Note not archived" : `Note archive ${input.outcome === "archived" ? "done" : "cancelled"} (by ${input.by})`,
      description: input.title.slice(0, 4096),
    }],
    components: input.outcome === "archived" && input.noteId && customId.length <= 100
      ? [row([{ type: BUTTON, style: 2, label: "Restore", custom_id: customId }])]
      : [],
  };
}

// Discord renders <t:unix:F> in each viewer's own timezone. A series shows its schedule and next time.
function reminderCard(input: ReminderCardInput): object {
  const when = `<t:${Math.floor(Date.parse(input.at) / 1000)}:F>`;
  return {
    embeds: [{
      title: input.schedule ? "⏰ Repeating reminder set" : "⏰ Reminder set",
      description: input.text.slice(0, 4096),
      fields: input.schedule
        ? [{ name: "Repeats", value: input.schedule.slice(0, 1024) }, { name: "Next", value: when }]
        : [{ name: "When", value: when }],
      footer: { text: "React ⏰ on the reminder when it fires to snooze it 1h" },
    }],
    components: [row([
      { type: BUTTON, style: 2, label: input.schedule ? "Stop repeating" : "Cancel", custom_id: `bean:cancel-reminder:${input.reminderId}` },
    ])],
  };
}

// Discord embed description cap; also the modal text-input cap, so a stored prompt never
// overflows what the Edit modal can hold.
const LIVE_PROMPT_LIMIT = 4000;
// An expired card drops this field: anything only true of an open card goes in it.
const HOW_IT_WORKS = "How it works";
const RESUME_LAZY_NOTE = "Picks up where it left off on your next message here — nothing runs until then.";

function liveSessionProposalCard(input: LiveSessionProposalCardInput): object {
  // A resumed session's project is locked (a field, no picker) and it has no opening turn, so no
  // prompt or skill either: the channel's first message opens it.
  const resuming = input.continues !== undefined;
  // Discord: select value ≤ 100 chars (drops any project whose path is longer), ≤ 25 options.
  const projectSelect = {
    type: STRING_SELECT,
    custom_id: `bean:live-project:${input.proposalId}`,
    placeholder: "Project",
    options: input.projects
      .filter((p) => p.path.length <= 100)
      .slice(0, 25)
      .map((p) => ({ label: p.name.slice(0, 100), value: p.path, default: p.name === input.projectName })),
  };
  const skillRows = resuming ? [] : skillSelectRows(`bean:live-skill:${input.proposalId}`, input.skills, input.skillName);
  const cliRows = input.clis.length > 0
    ? [row([{
        type: STRING_SELECT,
        custom_id: `bean:live-cli:${input.proposalId}`,
        placeholder: "CLI",
        options: input.clis.slice(0, 25).map((c) => ({ label: c, value: c, default: c === input.cli })),
      }])]
    : [];
  // The selected CLI's models (re-rendered on a CLI switch); none configured = its own default.
  const models = input.models.filter((m) => m.availableOn.includes(input.cli as CliName));
  const modelRows = models.length > 0
    ? [row([{
        type: STRING_SELECT,
        custom_id: `bean:live-model:${input.proposalId}`,
        placeholder: "Model (optional)",
        options: models.slice(0, 25).map((m) => ({ label: m.label.slice(0, 100), value: m.id, default: m.id === input.model })),
      }])]
    : [];
  const restricted = (input.steering ?? "restricted") === "restricted";
  const steeringHelp = restricted
    ? "Restricted: only the starter steers (add co-drivers in-session with `+driver @name`)."
    : "War-room: anyone in this channel steers.";
  return {
    embeds: [{
      title: resuming ? "Bean proposes continuing a session live" : "Bean proposes a live agent session",
      ...(resuming ? {} : { description: input.instruction.slice(0, LIVE_PROMPT_LIMIT) }),
      fields: [
        ...(resuming ? [
          { name: "Continues", value: clampField(input.continues ?? "") },
          { name: "Project", value: input.projectName.slice(0, FIELD_VALUE_LIMIT), inline: true },
          ...(input.agent ? [{ name: "Agent", value: input.agent, inline: true }] : []),
        ] : []),
        { name: HOW_IT_WORKS, value: `${resuming ? `${RESUME_LAZY_NOTE}\n` : ""}Output streams here; each steering message becomes the agent's next turn. Say \`stop\` to end it.\n${steeringHelp}` },
      ],
    }],
    // Discord caps a message at 5 action rows: project, skill, cli, model, buttons.
    components: [
      ...(resuming ? [] : [row([projectSelect])]),
      ...skillRows,
      ...cliRows,
      ...modelRows,
      // Start first: it's the one tap nearly every card gets. Mode is rarely changed, so it sits
      // by Cancel at the end.
      row([
        { type: BUTTON, style: 3, label: "Start session", custom_id: `bean:start-live:${input.proposalId}` },
        ...(resuming ? [] : [{ type: BUTTON, style: 1, label: "Edit prompt", custom_id: `bean:live-edit:${input.proposalId}` }]),
        // Label shows the CURRENT mode; tapping toggles restricted ⇄ war-room.
        { type: BUTTON, style: 2, label: restricted ? "Mode: Restricted" : "Mode: War-room", custom_id: `bean:live-mode:${input.proposalId}` },
        { type: BUTTON, style: 2, label: "Cancel", custom_id: `bean:cancel-live:${input.proposalId}` },
      ]),
    ],
  };
}

function liveSessionResultCard(input: LiveSessionResultCardInput): object {
  const title = input.outcome === "started"
    ? `Live session started in ${input.projectName} (by ${input.startedBy})`
    : input.outcome === "cancelled"
      ? `Live session cancelled (by ${input.startedBy})`
      : input.outcome === "failed" ? `Live session not started in ${input.projectName}`
      : `Live session in ${input.projectName} ended`;
  const description = input.prompt ? { description: input.prompt.slice(0, LIVE_PROMPT_LIMIT) } : {};
  if (input.outcome !== "ended") return { embeds: [{ title, ...description }], components: [] };
  const { footer, components } = continueLive(input);
  const fields = sessionFields(input, input.turns);
  return {
    embeds: [{ title, ...description, ...(fields.length ? { fields } : {}), ...(footer ? { footer } : {}) }],
    components,
  };
}

// A field, because Discord doesn't render timestamps in titles or footers; it keeps the countdown current itself.
function withDeadline(card: object, expiresAt: number): object {
  const { embeds: [embed] = [], ...rest } = card as { embeds?: { fields?: object[] }[] };
  if (!embed) return card;
  const at = Math.floor(expiresAt / 1000);
  return { ...rest, embeds: [{ ...embed, fields: [...(embed.fields ?? []), { name: OPEN_UNTIL, value: `<t:${at}:t> (<t:${at}:R>)` }] }] };
}

// `components: []`, not left out: an edit without the key keeps the old controls. The footer of a
// confirm card only ever explains its controls, so the expired line replaces it.
function expiredCard(card: object, lastLine = EXPIRED_LINE): object {
  const { embeds: [embed] = [] } = card as { embeds?: { title?: string; fields?: { name: string }[] }[] };
  if (!embed || embed.title?.startsWith(EXPIRED_TITLE)) return card;
  const { title = "", fields, ...rest } = embed;
  return {
    embeds: [{
      ...rest,
      title: (EXPIRED_TITLE + title).slice(0, 256),
      ...(fields ? { fields: fields.filter((f) => f.name !== HOW_IT_WORKS && f.name !== OPEN_UNTIL) } : {}),
      footer: { text: lastLine },
    }],
    components: [],
  };
}

export const discordCards: CardBuilders = {
  expiredCard, withDeadline,
  proposalCard, runningCard, finishedCard, noteProposalCard, noteResultCard, noteArchiveProposalCard, noteArchiveResultCard,
  reminderCard,
  skillProposalCard, skillResultCard, todoProposalCard, todoResultCard, sproutRunCard, coordinationCard, sendCard, routineProposalCard, routineResultCard,
  liveSessionProposalCard, liveSessionResultCard,
};
