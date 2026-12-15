import type { ComponentChildren, JSX } from "preact";
import { AgentAvatar } from "../../shared/AgentAvatar.js";

type Agent = Parameters<typeof AgentAvatar>[0]["agent"];

/** Every chat card sits in a reply row behind its asker's avatar, like a reply bubble (#1417). */
export function CardRow({ agent = "bean", children }: { agent?: Agent; children: ComponentChildren }) {
  return (
    <div class="bean-chat-row bean-delegate-row">
      <span class="bean-chat-row-avatar"><AgentAvatar agent={agent} /></span>
      <div class="bean-chat-stack">{children}</div>
    </div>
  );
}

export type CardTone = "running" | "done" | "failed" | "idle";

/** A settled card's state — a dot and a word at the end of its header — in place of the disabled
 * buttons it used to keep. Plain functions, not components, so the cards' text-walking tests see them. */
export const cardStatus = (label: string, tone: CardTone = "idle"): JSX.Element =>
  <span class={`bean-delegate-state bean-delegate-state--${tone}`} role="status">{label}</span>;

/** The one header line every chat card shares: title · meta, then its status once settled. */
export const cardHead = (title: ComponentChildren, meta?: ComponentChildren, status?: JSX.Element | null): JSX.Element => (
  <div class="bean-delegate-head">
    <span class="bean-delegate-title">{title}</span>
    {meta ? <span class="bean-delegate-meta">{meta}</span> : null}
    {status}
  </div>
);
