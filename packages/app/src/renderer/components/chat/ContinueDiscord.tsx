import { useState } from "preact/hooks";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { coreNameOf, useCoreStatus } from "../../shared/core-status.js";
import type { LiveCli } from "@bean/core";
import type { DestinationView } from "@bean/host";

/** The last channel picked — a renderer-only view pref (convention-renderer-view-prefs-in-localstorage). */
export const CONTINUE_CHANNEL_KEY = "bean.continueDiscord.channel";
const TITLE_MAX = 100;

/** The Discord channels a thread can open under: labelled `channel` rows only. */
export const continueChannels = (rows: readonly DestinationView[]): DestinationView[] =>
  rows.filter((r) => r.surface === "discord" && r.kind === "channel" && r.label);

/** The plain chat's link copy (#1579): it stays here, linked. */
export const LINK_COPY = "Your recent messages go along as context. This chat stays here — reply from either side. Messages you send here also post to the thread.";
/** An agent chat's link copy (#1587): its session keeps running here, the thread steers it. */
export const agentLinkCopy = (agent: LiveCli, coreName: string): string =>
  `Your ${AGENT_NAMES[agent]} session keeps running on ${coreName}. The thread can steer it and shows its replies.`;
/** A chat with a plan links all the same (#1587): the plan stays off the thread. */
export const LINK_PLAN_NOTE = "The plan keeps running here; its steps aren't posted to the thread.";
export const LINK_RECALL = "While linked, Bean only uses what's shared in that channel — not your private memories.";

/** Continue in Discord (#697): the chat header's button and its picker. The chat links to the thread and stays here (#1579). `disabled` =
 * why it can't run now (shown as the button's tooltip). `agent` = the addressed agent's open session (#1587), `plan` = the chat has a
 * plan: both keep running here. `onContinue` resolves to an error to show, or undefined once the chat is linked. */
export function ContinueDiscord({ disabled, title, agent, plan, onContinue }: {
  disabled?: string;
  title: string;
  agent?: LiveCli;
  plan?: boolean;
  onContinue: (channelId: string, title: string) => Promise<string | undefined>;
}) {
  const coreName = coreNameOf(useCoreStatus());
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
                <div class="bean-offer-ask">{agent ? agentLinkCopy(agent, coreName) : LINK_COPY}</div>
                <div class="bean-offer-ask" role="note">{LINK_RECALL}</div>
                {plan ? <div class="bean-offer-ask" role="note">{LINK_PLAN_NOTE}</div> : null}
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
