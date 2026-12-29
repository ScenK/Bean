import type { ComponentProps } from "preact";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { liveTurnRunning, MAX_DESK_TEXT, READ_ONLY_FOOT, REFUSAL_TEXT, useSyncedChat, type SyncedChat as RealSynced } from "../renderer/components/chat/SyncedChat.js";
import { syncedRowKeys } from "../renderer/components/chat/translate.js";
import { AGENT_NAMES } from "../renderer/shared/AgentAvatar.js";
import { runAction, type Built } from "./rows.js";
import { answerChat, showChat, translate } from "./screen.js";
import type { Action, ChatView, Row } from "./wire.js";

// SyncedChat's stand-in for a page nobody sees: a Discord or Teams chat in the native chat screen.
export * from "../renderer/components/chat/SyncedChat.js";

export function SyncedChat(props: ComponentProps<typeof RealSynced>) {
  const chat = useSyncedChat(props);
  const keys = useMemo(() => syncedRowKeys(chat.rows), [chat.rows]);
  const now = useRef({ ...props, ...chat, keys });
  now.current = { ...props, ...chat, keys };

  const build = (): { view: ChatView; rows: Built[] } => {
    const { listing, botRunning, notice, onOpenHere, beanName, surface, rows, keys, pending, errors, readOnly, placeholder, ending, opening, end, continueLive } = now.current;
    const row = (r: Row, run: Built["run"] = {}): Built => ({ row: r, run });
    const line = (id: string, tone: Row["tone"], text: string, action?: Action, run?: () => unknown): Built =>
      row({ id, kind: "status", tone, text, ...(action ? { actions: [action] } : {}) }, action && run ? { [action.id]: run } : {});
    const cli = listing.liveCli ?? "claude";
    const bar = listing.archived || notice !== undefined ? undefined
      : !botRunning ? line("bar", "info", `The ${surface} bot isn't running — start it in Settings to continue this chat here.`)
      : listing.live ? line("bar", "info", `${AGENT_NAMES[cli]} · live in ${surface}`, { id: "end", label: "End", ...(ending ? { blocked: "Ending…" } : {}) }, end)
      : listing.resumable ? line("bar", "info", "Session ended", { id: "live", label: "Continue live", ...(opening ? { blocked: "Opening…" } : {}) }, continueLive)
      : undefined;
    return {
      view: {
        mountId: `${listing.surface}:${listing.conversationId}`, draftKey: `${listing.surface}:${listing.conversationId}`, home: false, beanName, incognito: false, canIncognito: false, mode: "bean",
        agents: [], open: [], busy: pending.length > 0 || liveTurnRunning(listing, rows), model: { id: "model", label: "Model", kind: "pick", value: "" }, skills: [],
        ...(readOnly ? { readOnly: { text: placeholder, actions: [] } } : {}), newPosts: false,
      },
      rows: [
        ...rows.map((r, i): Built => {
          const id = keys[i]!;
          if (r.role === "status") return line(id, "info", r.text);
          return r.role === "user" ? row({ id, kind: "me", text: r.text, ...(r.name ? { via: r.name } : {}) })
            : row({ id, kind: "say", who: r.role === "agent" ? r.agent ?? "bean" : "bean", text: r.text });
        }),
        ...pending.map((p) => row({ id: `pending-${p.id}`, kind: "me", text: p.text, pending: `Sent to ${surface}` })),
        ...(pending.length === 0 && liveTurnRunning(listing, rows) ? [row({ id: "working", kind: "working", who: cli, text: `${AGENT_NAMES[cli]} is working — progress shows in ${surface}` })] : []),
        ...errors.map((e) => line(`error-${e.id}`, "error", e.text)),
        ...(notice ? [line("notice", "error", notice)] : []),
        ...(listing.adoptable && onOpenHere ? [line("adopt", "info", "This thread has a live session — open it as a desk chat to work on it here", { id: "open", label: "Open here" }, onOpenHere)] : []),
        ...(bar ? [bar] : []),
        line("foot", "info", `Cards, approvals and memory receipts stay in ${surface}.${listing.surface === "discord" && !listing.adoptable ? ` ${READ_ONLY_FOOT}` : ""}`),
      ],
    };
  };
  useLayoutEffect(() => { showChat(build); });
  useLayoutEffect(() => {
    answerChat({
      translate,
      send: async ({ text, images }) => {
        const c = now.current;
        if (images?.length) return { kind: "held", hint: `Only text goes to ${c.surface} from here.` };
        if (text.trim().length > MAX_DESK_TEXT) return { kind: "held", hint: REFUSAL_TEXT["too-long"] };
        if (!c.sendable(text)) return { kind: "held", ...(c.readOnly ? { hint: c.placeholder } : {}) };
        return await c.send(text) ? { kind: "sent" } : { kind: "held" }; // its error row says why
      },
      rowAction: async ({ row, action }) => { await runAction(build().rows, row, action); },
    });
  }, []);
  return null;
}
