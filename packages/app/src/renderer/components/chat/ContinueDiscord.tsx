import { useState } from "preact/hooks";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { LiveCli } from "@bean/core";
import type { DestinationView } from "@bean/host";

/** The last channel picked — a renderer-only view pref (convention-renderer-view-prefs-in-localstorage). */
export const CONTINUE_CHANNEL_KEY = "bean.continueDiscord.channel";
const TITLE_MAX = 100;

/** The Discord channels a thread can open under: labelled `channel` rows only. */
export const continueChannels = (rows: readonly DestinationView[]): DestinationView[] =>
  rows.filter((r) => r.surface === "discord" && r.kind === "channel" && r.label);

/** What the dialog says moves (#1453): the addressed agent's session, or the chat's recent messages;
 * then every other open session, which ends here. */
export function continueCopy(agent: LiveCli | undefined, siblings: readonly LiveCli[], count: number, summary?: boolean): string {
  const moves = agent
    ? `Your ${AGENT_NAMES[agent]} session moves to the thread and ends here.`
    : `Up to ${count} recent message${count === 1 ? "" : "s"}${summary ? " and a summary of the earlier chat" : ""} go along as context.`;
  const names = siblings.filter((s) => s !== agent).map((s) => AGENT_NAMES[s]);
  const ends = names.length ? ` ${names.join(" and ")} ${names.length === 1 ? "doesn't move — its session ends" : "don't move — their sessions end"}.` : "";
  return `${moves}${ends}`;
}

/** Continue in Discord (#697): the chat header's button and its picker. `disabled` = why it can't
 * run now (shown as the button's tooltip). `agent` = the addressed agent's open session, which moves;
 * `siblings` = the chat's other open sessions, which end. `onContinue` resolves to an error to show,
 * or undefined once the chat moved. */
/** The plain chat's link copy (#1579): it stays here, linked. */
export const LINK_COPY = "Your recent messages go along as context. This chat stays here — reply from either side. Messages you send here also post to the thread.";
/** An agent chat's link copy (#1587): its session keeps running here, the thread steers it. */
export const agentLinkCopy = (agent: LiveCli): string =>
  `Your ${AGENT_NAMES[agent]} session keeps running on this Mac. The thread can steer it and shows its replies.`;
/** A chat with a plan links all the same (#1587): the plan stays off the thread. */
export const LINK_PLAN_NOTE = "The plan keeps running here; its steps aren't posted to the thread.";
export const LINK_RECALL = "While linked, Bean only uses what's shared in that channel — not your private memories.";

export function ContinueDiscord({ disabled, title, agent, siblings = [], count, summary, planPaused, plan, links, onContinue }: {
  disabled?: string;
  title: string;
  agent?: LiveCli;
  siblings?: readonly LiveCli[];
  /** Recent messages the plain chat carries over (agent mode carries the session instead). */
  count: number;
  /** The chat has a summary of its older messages, which goes along too. */
  summary?: boolean;
  /** The chat's plan is paused (#1456): continuing ends it — nothing of it moves. */
  planPaused?: boolean;
  /** A chat that links to the thread and stays here (#1579; `agent` = the addressed agent, #1587), not one that moves. */
  links?: boolean;
  /** The chat has a plan (#1587): linking leaves it running here. */
  plan?: boolean;
  onContinue: (channelId: string, title: string) => Promise<string | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const [channels, setChannels] = useState<DestinationView[] | undefined>(undefined);
  const [pick, setPick] = useState("");
  const [name, setName] = useState(title);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const show = (): void => {
    setOpen(true);
    setName(title);
    setError(undefined);
    setChannels(undefined);
    window.bean.destinationsList().then((rows) => {
      const list = continueChannels(rows ?? []);
      setChannels(list);
      const last = localStorage.getItem(CONTINUE_CHANNEL_KEY);
      setPick(list.some((c) => c.conversationId === last) ? last! : list[0]?.conversationId ?? "");
    }, () => setChannels([]));
  };
  const submit = async (): Promise<void> => {
    if (sending || !pick || !name.trim()) return;
    setSending(true);
    setError(undefined);
    localStorage.setItem(CONTINUE_CHANNEL_KEY, pick);
    const err = await onContinue(pick, name.trim());
    setSending(false);
    if (err) setError(err);
    else setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        class="bean-chat-continue"
        disabled={disabled !== undefined}
        title={disabled ?? "Continue this chat in a Discord thread"}
        onClick={show}
      >Continue in Discord</button>
      {open ? (
        <div class="bean-memory-review">
          <div class="bean-memory-review-card bean-continue-card" role="dialog" aria-label="Continue in Discord">
            <div class="bean-memory-review-title">Continue in Discord</div>
            {channels === undefined ? (
              <div class="bean-offer-ask">Loading channels…</div>
            ) : channels.length === 0 ? (
              <div class="bean-offer-ask" role="note">
                No Discord channels yet — Bean lists the channels its Discord bot can post in once it has seen them.
              </div>
            ) : (
              <>
                <label class="bean-send-pick">
                  <span class="bean-offer-ask">Channel</span>
                  <select
                    class="bean-send-select"
                    aria-label="Channel"
                    value={pick}
                    disabled={sending}
                    onChange={(e) => setPick((e.currentTarget as HTMLSelectElement).value)}
                  >
                    {channels.map((c) => <option key={c.conversationId} value={c.conversationId}>{c.label}</option>)}
                  </select>
                </label>
                <label class="bean-send-pick">
                  <span class="bean-offer-ask">Thread title</span>
                  <input
                    class="bean-input"
                    aria-label="Thread title"
                    maxLength={TITLE_MAX}
                    value={name}
                    disabled={sending}
                    onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
                  />
                </label>
                {links ? (
                  <>
                    <div class="bean-offer-ask">{agent ? agentLinkCopy(agent) : LINK_COPY}</div>
                    <div class="bean-offer-ask" role="note">{LINK_RECALL}</div>
                    {plan ? <div class="bean-offer-ask" role="note">{LINK_PLAN_NOTE}</div> : null}
                  </>
                ) : (
                  <div class="bean-offer-ask">
                    {continueCopy(agent, siblings, count, summary)}
                    {" "}This chat becomes read-only.
                  </div>
                )}
                {planPaused && !links ? <div class="bean-offer-ask" role="note">The paused plan ends here and its remaining steps don't run. Its agents' sessions and replies count as this chat's — they move as described above.</div> : null}
                <div class="bean-offer-ask" role="note">Bean opens a public thread — anyone in the channel can read it.</div>
              </>
            )}
            {error ? <div class="bean-status bean-status--error">{error}</div> : null}
            <div class="bean-card-actions">
              <button
                type="button"
                class="bean-btn"
                disabled={sending || !pick || !name.trim() || !channels?.length}
                onClick={() => void submit()}
              >{sending ? "Continuing…" : "Continue in Discord"}</button>
              <button type="button" class="bean-btn bean-btn--ghost" disabled={sending} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
