import { useMemo } from "preact/hooks";
import type { AvailableModel, CliName, Proactivity, Project, Routine, RoutineChatopsSink, RoutineWatch, Skill, WatchWindow } from "@bean/core";
import { homeDmNames, type HomeDms } from "@bean/core/sprout-trigger";
import type { DestinationView, RoutineStateView } from "@bean/host";
import type { Capabilities } from "../../shared/capabilities.js";
import { StepsEditor } from "./StepsEditor.js";
import { chatTargets, isDmSink } from "./chat-sinks.js";
import { DestinationPicker } from "./DestinationPicker.js";
import { FINAL_STEP_HINT } from "./step-ids.js";
import { everyMinutes, intervalText, WATCH_MINUTES, windowTooShortNote, type WatchStatus } from "./watch-status.js";
import { nextRunView, UNKNOWN_TZ, type ScheduleZone } from "./core-zone.js";
import { buildCron, DAY_OPTIONS, TIME_OPTIONS, timeLabel, toSentence, type DaySel } from "./cadence.js";

export const NO_NOTIFY = (host: string | undefined): string =>
  `${host ?? "this core"} can't raise a desktop notification — uncheck it`;

export interface RecipeTabProps {
  draft: Routine;
  setDraft: (r: Routine) => void;
  selected: string | undefined;
  creating: boolean;
  savedRoutine: Routine | undefined;
  selectedState: RoutineStateView | undefined;
  status: WatchStatus | undefined;
  notifyOnly: boolean;
  checking: boolean;
  notice: string;
  canWrite: (op: string) => boolean;
  checkNow: () => Promise<void>;
  caps: Capabilities;
  zone: ScheduleZone;
  customCron: boolean;
  setCustomCron: (v: boolean) => void;
  setTrigger: (kind: "schedule" | "watch") => void;
  setWatch: (watch: RoutineWatch) => void;
  setWatchKind: (kind: RoutineWatch["kind"]) => void;
  setWatchWindow: (window: WatchWindow | undefined) => void;
  skills: Skill[];
  projects: Project[];
  catalogReady: boolean;
  clis: CliName[];
  models: AvailableModel[];
  beanName: string;
  proactivity: Proactivity;
  homeDms: HomeDms | undefined;
  canNotify: boolean;
  chatDestinations: DestinationView[];
  routines: Routine[];
  sinkId: (c: RoutineChatopsSink) => number;
  sameSink: (from: RoutineChatopsSink, to: RoutineChatopsSink) => RoutineChatopsSink;
  refresh: () => Promise<unknown>;
  reloadDestinations: () => Promise<void>;
}

// The Recipe tab: trigger (When), the steps and the digest sinks (Report).
export function RecipeTab(props: RecipeTabProps) {
  const {
    draft, setDraft, selected, creating, savedRoutine, selectedState, status, notifyOnly, checking, notice, canWrite, checkNow,
    caps, zone, customCron, setCustomCron, setTrigger, setWatch, setWatchKind, setWatchWindow, skills, projects, catalogReady,
    clis, models, beanName, proactivity, homeDms, canNotify, chatDestinations, routines, sinkId, sameSink, refresh, reloadDestinations,
  } = props;
  // --- cadence derivations --------------------------------------------------
  const sentence = toSentence(draft.cron ?? "");
  const cadenceCustom = customCron || sentence === null;
  const day: DaySel = sentence?.day ?? "everyday";
  const timeValue = sentence ? `${sentence.hour}:${sentence.minute}` : "8:0";
  const timeOptions = useMemo(() => {
    if (TIME_OPTIONS.some((o) => o.value === timeValue)) return TIME_OPTIONS;
    const [h, m] = timeValue.split(":").map(Number) as [number, number];
    return [{ value: timeValue, label: timeLabel(h, m) }, ...TIME_OPTIONS];
  }, [timeValue]);
  const nrv = nextRunView(draft.cron ?? "", new Date(), zone);

  // Picking a schedule is the owner choosing one: a graduated plan's placeholder (#1455) stops pending.
  const setCron = (cron: string): void => {
    const { schedulePending: _pending, ...rest } = draft;
    setDraft({ ...rest, cron });
  };
  const setDay = (v: string): void => {
    if (v === "custom") { setCustomCron(true); return; }
    setCron(buildCron(v as DaySel, sentence?.hour ?? 8, sentence?.minute ?? 0));
  };
  const setTime = (v: string): void => {
    const [h, m] = v.split(":").map(Number) as [number, number];
    setCron(buildCron(day, h, m));
  };
  const sinkTargets: string[] = [];
  if (draft.sinks.note) sinkTargets.push("your Daily Dashboard");
  const chatTargetList = chatTargets(draft.sinks.chatops);
  const stepless = draft.steps.length === 0;
  const dmCopies = draft.feedBrain ? homeDmNames(homeDms) : "";
  // Inert on a notify-only watch (deliverDigest ignores it there), so the footer doesn't claim it.
  const quiet = chatTargetList.length > 0 && draft.sinks.chatopsOnlyOnProblems === true && !(draft.watch && stepless);
  // The chat brief sums up only ok runs with steps: never under only-on-problems, never stepless.
  const brief = chatTargetList.length > 0 && !draft.sinks.chatopsVerbatim && !quiet && !stepless;
  if (quiet) sinkTargets.push(`${chatTargetList.join(" and ")} only when a run needs you`);
  else if (!brief) sinkTargets.push(...chatTargetList);
  if (draft.sinks.notify && canNotify) sinkTargets.push("a desktop notification");
  const briefTargets = brief ? [...chatTargetList] : [];
  // No chat sink left = the only-on-problems and verbatim rules have nothing to govern; drop them.
  const setChatops = (chatops: RoutineChatopsSink[]): void => {
    const { chatops: _c, chatopsOnlyOnProblems: _q, chatopsVerbatim: _v, ...rest } = draft.sinks;
    setDraft({ ...draft, sinks: chatops.length > 0 ? { ...draft.sinks, chatops } : rest });
  };

  return (
    <>
        <div class="bean-skills-projects">
          <div class="bean-routines-section-head">
            <div class="bean-field-label">TRIGGER</div>
            <div class="bean-rb-seg bean-rb-seg--small">
              <button type="button" class={`bean-rb-seg-btn${draft.watch ? "" : " bean-rb-seg-btn--on"}`} onClick={() => setTrigger("schedule")}>Schedule</button>
              <button type="button" class={`bean-rb-seg-btn${draft.watch ? " bean-rb-seg-btn--on" : ""}`} onClick={() => setTrigger("watch")}>Watch</button>
            </div>
          </div>
          {draft.watch ? (
            <>
              <div class="bean-routines-sentence">
                Check{" "}
                <select class="bean-routines-chip-select" value={draft.watch.kind} onChange={(e) => setWatchKind((e.target as HTMLSelectElement).value as RoutineWatch["kind"])}>
                  <option value="command">a command</option>
                  <option value="feed">a feed</option>
                </select>{" "}
                every{" "}
                <select
                  class="bean-routines-chip-select"
                  value={String(everyMinutes(draft))}
                  onChange={(e) => setWatch({ ...draft.watch!, everyMinutes: Number((e.target as HTMLSelectElement).value) })}
                >
                  {[...new Set([...WATCH_MINUTES, everyMinutes(draft)])].sort((a, b) => a - b).map((m) => <option key={m} value={String(m)}>{intervalText(m)}</option>)}
                </select>{" "}
                <select
                  class="bean-routines-chip-select"
                  value={draft.watch.window ? "between" : "any"}
                  onChange={(e) => setWatchWindow((e.target as HTMLSelectElement).value === "between" ? { from: "09:00", to: "17:00" } : undefined)}
                >
                  <option value="any">any time</option>
                  <option value="between">between</option>
                </select>{" "}
                {draft.watch.window ? (
                  <>
                    <input
                      class="bean-input bean-input--boxed"
                      type="time"
                      aria-label="Window start"
                      required
                      value={draft.watch.window.from}
                      onChange={(e) => {
                        const from = (e.target as HTMLInputElement).value;
                        if (from) setWatchWindow({ ...draft.watch!.window!, from });
                      }}
                    />{" – "}
                    <input
                      class="bean-input bean-input--boxed"
                      type="time"
                      aria-label="Window end (blank = midnight)"
                      value={draft.watch.window.to ?? ""}
                      onChange={(e) => {
                        const to = (e.target as HTMLInputElement).value;
                        setWatchWindow({ from: draft.watch!.window!.from, ...(to ? { to } : {}) });
                      }}
                    />{" "}
                  </>
                ) : null}
                and {notifyOnly ? "notify me" : "queue each new item"}.
              </div>
              {draft.watch.kind === "command" ? (
                <textarea
                  class="bean-routines-watch-command"
                  spellcheck={false}
                  placeholder={'gh search prs --review-requested=@me --state=open --json url,title --jq \'.[] | {id: .url, text: "\\(.url) \\(.title)"}\''}
                  value={draft.watch.command}
                  onInput={(e) => setWatch({ ...(draft.watch as Extract<RoutineWatch, { kind: "command" }>), command: (e.target as HTMLTextAreaElement).value })}
                />
              ) : (
                <input
                  class="bean-input bean-input--boxed bean-routines-watch-url"
                  type="url"
                  placeholder="https://www.youtube.com/feeds/videos.xml?channel_id=UC…"
                  value={draft.watch.url}
                  onInput={(e) => setWatch({ ...(draft.watch as Extract<RoutineWatch, { kind: "feed" }>), url: (e.target as HTMLInputElement).value })}
                />
              )}
              {status ? (
                <div class="bean-routines-cadence-meta">
                  <span class={`bean-routines-next bean-routines-next--${status.tone}`}>
                    <span class="bean-routines-next-dot" />{status.text}
                  </span>
                  {savedRoutine?.watch && savedRoutine.enabled ? (
                    <button type="button" class="bean-btn bean-btn--ghost bean-routines-check" disabled={checking || !canWrite("routinesCheckNow")} onClick={() => void checkNow()}>
                      {checking ? "Checking…" : "Check now"}
                    </button>
                  ) : null}
                  {notice ? <span class="bean-routines-section-note">{notice}</span> : null}
                </div>
              ) : null}
              {status?.detail ? <div class={`bean-routines-watch-error bean-routines-watch-error--${status.tone}`}>{status.detail}</div> : null}
              {draft.watch.window ? (
                <span class="bean-routines-section-note">Times are {!caps.host ? "this Mac's local time" : zone.unknown ? `${caps.host}'s clock (${UNKNOWN_TZ})` : zone.label}. Changing the window doesn't re-seed.</span>
              ) : null}
              {windowTooShortNote(draft) ? <span class="bean-routines-section-note">{windowTooShortNote(draft)}</span> : null}
              <span class="bean-routines-section-note">
                Editing the {draft.watch.kind === "command" ? "command" : "feed URL"} re-seeds — what's there now won't fire.
              </span>
            </>
          ) : (
            <>
            {cadenceCustom ? (
              <div class="bean-routines-sentence">
                Run on a{" "}
                <span class="bean-routines-tz">custom schedule</span> —{" "}
                <input
                  class="bean-input bean-input--boxed bean-routines-cron-input"
                  type="text"
                  placeholder="cron (5 fields)"
                  value={draft.cron}
                  onInput={(e) => setCron((e.target as HTMLInputElement).value)}
                />
                {sentence ? (
                  <button type="button" class="bean-routines-custom-link" onClick={() => setCustomCron(false)}>use the simple picker</button>
                ) : null}
              </div>
            ) : (
              <div class="bean-routines-sentence">
                Run every{" "}
                <select class="bean-routines-chip-select" value={day} onChange={(e) => setDay((e.target as HTMLSelectElement).value)}>
                  {DAY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  <option value="custom">custom…</option>
                </select>{" "}
                at{" "}
                <select class="bean-routines-chip-select" value={timeValue} onChange={(e) => setTime((e.target as HTMLSelectElement).value)}>
                  {timeOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>{" "}
                <span class="bean-routines-tz">in {zone.label}</span>.
              </div>
            )}
            <div class="bean-routines-cadence-meta">
              <span class="bean-routines-cron-cap">cron&nbsp;&nbsp;{draft.cron}</span>
              <span class={`bean-routines-next${nrv.ok ? "" : " bean-routines-next--bad"}`}>
                <span class="bean-routines-next-dot" />{nrv.text}{draft.todoDriven ? " · only if the queue has items" : ""}
              </span>
            </div>
            </>
          )}
        </div>

        {notifyOnly ? null : (
        <>
        <div class="bean-routines-divider" />

        <div class="bean-skills-projects">
          <div class="bean-routines-section-head">
            <div class="bean-field-label">WHAT BEAN DOES</div>
            <span class="bean-routines-section-note">
              {draft.steps.length} step{draft.steps.length === 1 ? "" : "s"}
              {draft.watch ? " · run in order on each new item" : (draft.maxParallel ?? 1) > 1 ? ` · run on up to ${draft.maxParallel} queued todos at once · one digest each`
                : draft.todoDriven ? " · run in order on each queued todo · one digest at the end" : " · run in order · one digest at the end"}
            </span>
          </div>
          <StepsEditor
            // Per sprout: the open step never follows its index into another sprout.
            key={creating ? "new" : selected ?? ""}
            steps={draft.steps}
            onSteps={(steps) => setDraft({ ...draft, steps })}
            skills={skills}
            projects={projects}
            projectsReady={catalogReady}
            clis={clis}
            models={models}
            {...(draft.watch ? { addHint: "— runs on each new item, in order" } : {})}
          />
        </div>
        </>
        )}

        <div class="bean-routines-divider" />

        <div class="bean-skills-projects">
          <div class="bean-field-label">DIGEST SINKS</div>
          {/* Legacy sinks that no longer deliver (#1221): shown so the owner can remove them — never stripped silently. */}
          {selectedState?.sinkProblems?.length ? (
            <div class="bean-routines-section-note bean-routines-row-sub--bad" role="note">
              {selectedState.sinkProblems.map((p) => <div key={p}>⚠ {p}</div>)}
            </div>
          ) : null}
          {notifyOnly ? null : (
            <label class="bean-routines-sink-row bean-routines-final-step">
              <span>Report</span>
              <select
                class="bean-routines-chip-select"
                aria-label="What each run reports"
                value={draft.finalStepDigest ? "final" : "digest"}
                onChange={(e) => {
                  const { finalStepDigest: _d, ...rest } = draft;
                  setDraft((e.target as HTMLSelectElement).value === "final" ? { ...rest, finalStepDigest: true } : rest);
                }}
              >
                <option value="digest">{beanName}&apos;s digest (default)</option>
                <option value="final">Use final step output</option>
              </select>
              <span class="bean-routines-sink-hint">{FINAL_STEP_HINT[draft.finalStepDigest ? "final" : "digest"]}</span>
            </label>
          )}
          <div class="bean-routines-sink-heading">For you</div>
          {/* One Home relationship: feed Bean's proactive brain (Seeds & check-ins), never raw sprout broadcasts. */}
          <label class="bean-routines-sink-row bean-routines-feed-brain">
            <input
              type="checkbox"
              checked={draft.feedBrain === true}
              onChange={(e) => {
                const { feedBrain: _f, ...rest } = draft;
                setDraft((e.target as HTMLInputElement).checked ? { ...rest, feedBrain: true } : rest);
              }}
            />
            <span class="bean-routines-sink-name">Let {beanName} watch what this finds</span>
            <span class="bean-routines-sink-hint">Seeds &amp; check-ins · leave work sprouts off.</span>
          </label>
          {draft.feedBrain && proactivity === "off" ? (
            <div class="bean-routines-sink-row bean-routines-sink-suboption bean-routines-sink-hint bean-routines-home-dms" role="note">
              Check-ins are off in Settings — {beanName} won&apos;t plant Seeds or check in until you turn them on.
            </div>
          ) : draft.feedBrain && homeDms ? (
            <div class="bean-routines-sink-row bean-routines-sink-suboption bean-routines-sink-hint bean-routines-home-dms">
              {dmCopies
                ? `Check-ins go to your chat with ${beanName} and ${dmCopies}. Full runs stay in Dashboard.`
                : `Check-ins go to your chat with ${beanName}. Full runs stay in Dashboard.`}
            </div>
          ) : null}
          <label class="bean-routines-sink-row">
            <input
              type="checkbox"
              checked={draft.sinks.note === true}
              onChange={(e) => setDraft({ ...draft, sinks: { ...draft.sinks, note: (e.target as HTMLInputElement).checked || undefined } })}
            />
            Save digest as a note
          </label>
          {/* A headless core can't raise one: offered only to uncheck a saved one (#1536). */}
          {canNotify || draft.sinks.notify ? (
            <label class="bean-routines-sink-row">
              <input
                type="checkbox"
                checked={draft.sinks.notify === true}
                onChange={(e) => setDraft({ ...draft, sinks: { ...draft.sinks, notify: (e.target as HTMLInputElement).checked || undefined } })}
              />
              {canNotify ? "Send a desktop notification" : `Send a desktop notification — ${NO_NOTIFY(caps.host)}`}
            </label>
          ) : null}
          {draft.sinks.home !== undefined ? (
            <div class="bean-routines-sink-row">
              <span>Home post (retired)</span>
              <button
                type="button"
                class="bean-skills-delete-link"
                aria-label="Remove the Home sink"
                title="Remove"
                onClick={() => { const { home: _h, ...rest } = draft.sinks; setDraft({ ...draft, sinks: rest }); }}
              >×</button>
            </div>
          ) : null}
          <div class="bean-routines-sink-heading">Post to others</div>
          {(["discord", "teams"] as const).map((transport) => {
            const label = transport === "discord" ? "Discord" : "Teams";
            const room = transport === "discord" ? "channel" : "conversation";
            // Rows index the full list, so each row edits/removes only its own entry.
            const all = draft.sinks.chatops ?? [];
            const rows = all.map((c, i) => ({ c, i })).filter(({ c }) => c.transport === transport);
            return (
              <div key={transport} class="bean-routines-sink-group">
                {/* Owner DMs are Home's DM copy now (#1068); a legacy DM-to-you row stays visible to remove (#1221). */}
                {rows.map(({ c, i }) => isDmSink(c) ? (
                  <div key={i} class="bean-routines-sink-row bean-routines-sink-suboption">
                    <span>DM to you (retired)</span>
                    <button
                      type="button"
                      class="bean-skills-delete-link"
                      aria-label={`Remove ${label} DM to you`}
                      title="Remove"
                      onClick={() => setChatops(all.filter((_, j) => j !== i))}
                    >×</button>
                  </div>
                ) : c.user !== undefined ? (
                  <div key={i} class="bean-routines-sink-row bean-routines-sink-suboption">
                    <span>{label} member DM ({c.user})</span>
                    <button
                      type="button"
                      class="bean-skills-delete-link"
                      aria-label={`Remove ${label} member DM ${c.user}`}
                      title="Remove"
                      onClick={() => setChatops(all.filter((_, j) => j !== i))}
                    >×</button>
                  </div>
                ) : (
                  <DestinationPicker
                    // Per sprout and per sink: naming state never follows a row index into another sink.
                    key={`${creating ? "new" : selected ?? ""}:${sinkId(c)}`}
                    sink={c}
                    label={label}
                    room={room}
                    destinations={chatDestinations}
                    routines={routines}
                    onChange={(next) => setChatops(all.map((x, j) => (j === i ? sameSink(x, next) : x)))}
                    onRemove={() => setChatops(all.filter((_, j) => j !== i))}
                    onNamedRaw={(id, alias) => {
                      setChatops(all.map((x) => (x.transport === transport && x.channel?.trim() === id ? sameSink(x, { transport, alias }) : x)));
                      void refresh();
                      void reloadDestinations();
                    }}
                    reloadDestinations={reloadDestinations}
                    canName={canWrite("destinationsName")}
                  />
                ))}
                <button
                  type="button"
                  class="bean-routines-sink-add bean-routines-sink-suboption"
                  onClick={() => setChatops([...all, { transport, channel: "" }])}
                >+ Add {label} {room}</button>
              </div>
            );
          })}
          {draft.sinks.chatops?.some((c) => c.channel !== undefined) ? (
            <div class="bean-routines-section-note">
              A new Teams conversation needs one @mention of the bot before Bean can post there. A bad id shows up as a DM notice to you after retries.
            </div>
          ) : null}
          {/* Hidden for notify-only watches: their fires are always "ok", so the rule would mute them. */}
          {(draft.sinks.chatops?.length ?? 0) > 0 && !notifyOnly ? (
            <label class="bean-routines-sink-row bean-routines-only-on-problems">
              <input
                type="checkbox"
                checked={draft.sinks.chatopsOnlyOnProblems === true}
                onChange={(e) => setDraft({ ...draft, sinks: { ...draft.sinks, chatopsOnlyOnProblems: (e.target as HTMLInputElement).checked || undefined } })}
              />
              Only message Discord and Teams when a run needs me
            </label>
          ) : null}
          {(draft.sinks.chatops?.length ?? 0) > 0 && !notifyOnly ? (
            <label class="bean-routines-sink-row bean-routines-chat-brief">
              <input
                type="checkbox"
                checked={draft.sinks.chatopsVerbatim !== true}
                onChange={(e) => {
                  const { chatopsVerbatim: _v, ...rest } = draft.sinks;
                  setDraft({ ...draft, sinks: (e.target as HTMLInputElement).checked ? rest : { ...rest, chatopsVerbatim: true } });
                }}
              />
              Sum up as a short brief
              <span class="bean-routines-sink-hint">Off = post the full digest word for word</span>
            </label>
          ) : null}
          <span class="bean-routines-digest-line">
            <span class="bean-routines-bean-chip" />
            {briefTargets.length > 0
              ? <span>Posts a brief to <b>{briefTargets.join(", ")}</b>{sinkTargets.length > 0 ? <> and a digest to <b>{sinkTargets.join(", ")}</b></> : null}{draft.feedBrain ? <> · feeds <b>{beanName}&apos;s Seeds</b></> : null}</span>
              : sinkTargets.length > 0
                ? <span>Posts a digest to <b>{sinkTargets.join(", ")}</b>{draft.feedBrain ? <> · feeds <b>{beanName}&apos;s Seeds</b></> : null}</span>
                : draft.feedBrain
                  ? <span>Feeds <b>{beanName}&apos;s Seeds &amp; check-ins</b> — full runs stay in Dashboard.</span>
                  : "No digest sink — results stay in Dashboard."}
          </span>
        </div>
    </>
  );
}
