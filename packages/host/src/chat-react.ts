import {
  dispatchReaction, lookupBeanMessage, MAIN_CONVERSATION_ID, OWNER_SUBJECT, parseReactionEmoji, recordBeanMessage,
  HOME_POST_MAX_CHARS, type ConversationStore, type ReactionDeps, type ReactionOutcome,
} from "@bean/core";

// Desktop reactions (#1286): Chat and Home (local or a remote shell) go through core's
// `dispatchReaction` as the owner. A Home message's id is its main-log turn key — `post:<id>` for a
// post (bound at insert), `desktop:<turn>:reply` for Bean's reply (bound as it's logged; any other
// assistant turn the log holds is bound here on its first reaction).

/** What a chat sends: the message's id, the emoji, and its text (the 🧠/🌱/👍 excerpt). `removed`
 * = toggled off: the shell clears its own pill; nothing on the core changes. */
export interface ChatReactRequest { messageId: string; emoji: string; text: string; removed?: boolean }

export interface ChatReactDeps {
  dbFile: string;
  /** Bean's name: the reacted message's author label (only Bean's messages offer reactions). */
  personaName: () => string;
  /** The main conversation's log, undefined before the cutover. */
  mainLog: () => ConversationStore | undefined;
  remember?: ReactionDeps["remember"];
  plantSeed?: ReactionDeps["plantSeed"];
  onError?: (err: unknown) => void;
}

const ID_MAX = 200;

function checkRequest(req: unknown): ChatReactRequest {
  const r = req as Partial<ChatReactRequest> | null;
  if (typeof r !== "object" || r === null || typeof r.messageId !== "string" || r.messageId === "" || r.messageId.length > ID_MAX
    || typeof r.emoji !== "string" || r.emoji.length > 32 || typeof r.text !== "string" || r.text.length > HOME_POST_MAX_CHARS
    || (r.removed !== undefined && typeof r.removed !== "boolean")) throw new Error("malformed reaction");
  return r as ChatReactRequest;
}

/** `chat.main` = this chat is Home on the main log; `chat.offRecord` = its 🕶 is on now (read live, so
 * a 🧠 still extracting when it turns on saves nothing). Rejects only a malformed request; anything
 * that doesn't apply resolves ignored. */
export function buildChatReact(deps: ChatReactDeps) {
  return async (chat: { main: boolean; offRecord: () => boolean }, raw: unknown): Promise<ReactionOutcome> => {
    const req = checkRequest(raw);
    if (req.removed) return { ignored: "removed" };
    const emoji = parseReactionEmoji(req.emoji);
    if (!emoji) return { ignored: "unknown" };
    // Off the record: no memory, Seed or history line from this chat. ✅ only closes a Seed.
    if (chat.offRecord() && emoji !== "check") return { ignored: "forbidden" };
    const log = chat.main ? deps.mainLog() : undefined;
    // A task chat has no Home posts and no history on the core: only 🧠/🌱 apply there.
    if (!log && emoji !== "brain" && emoji !== "seedling") return { ignored: "no-verb" };
    if (log && !lookupBeanMessage(deps.dbFile, "desktop", req.messageId) && log.hasTurn(MAIN_CONVERSATION_ID, req.messageId, "assistant")) {
      recordBeanMessage(deps.dbFile, "desktop", [req.messageId], { kind: "reply" });
    }
    const name = deps.personaName();
    return dispatchReaction({
      surface: "desktop",
      // Task chats share one 🧠 budget; Home's is the main conversation's.
      conversationId: log ? MAIN_CONVERSATION_ID : "desktop",
      messageId: req.messageId,
      emoji: req.emoji,
      actor: { id: OWNER_SUBJECT, name: "the owner" },
      target: async () => ({ text: req.text, authorName: name }),
    }, {
      dbFile: deps.dbFile,
      roleOf: () => "owner",
      ...(deps.remember ? { remember: (m) => deps.remember!({ ...m, offRecord: chat.offRecord }) } : {}),
      ...(deps.plantSeed ? { plantSeed: deps.plantSeed } : {}),
      appendTurn: (id, turn, opts) => {
        if (!log || id !== MAIN_CONVERSATION_ID) throw new Error("no history for this chat");
        return log.append(id, turn, { ...opts, surface: "desktop" });
      },
      ...(deps.onError ? { onError: deps.onError } : {}),
    });
  };
}
