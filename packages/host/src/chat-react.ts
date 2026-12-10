import {
  dispatchReaction, lookupBeanMessage, MAIN_CONVERSATION_ID, mainDmBeanText, OWNER_SUBJECT, parseReactionEmoji, recordBeanMessage,
  HOME_POST_MAX_CHARS, type ConversationStore, type ReactionDeps, type ReactionOutcome,
} from "@bean/core";

// Desktop reactions (#1286): Chat and Home (local or a remote shell) go through core's
// `dispatchReaction` as the owner. A Home message's id is its main-log turn key — `post:<id>` for a
// post (bound at insert), `desktop:<turn>:reply` for Bean's reply (bound as it's logged; any other
// assistant turn the log holds is bound here on its first reaction). A Home `dm` row (#1309) is
// `main:<seq>`: Bean's reply in an owner DM, re-checked against the log on every reaction.

/** What a chat sends: the message's id, the emoji, and its text (the 🌱/👍 excerpt). `removed`
 * = toggled off: the shell clears its own pill; nothing on the core changes. */
export interface ChatReactRequest { messageId: string; emoji: string; text: string; removed?: boolean }

export interface ChatReactDeps {
  dbFile: string;
  /** Bean's name: the reacted message's author label (only Bean's messages offer reactions). */
  personaName: () => string;
  /** The main conversation's log, undefined before the cutover. */
  mainLog: () => ConversationStore | undefined;
  plantSeed?: ReactionDeps["plantSeed"];
  /** `reminders.json`: ⏰ on a Home reminder post snoozes it 1 h (#1345). Absent = no ⏰. */
  remindersFile?: string;
  onError?: (err: unknown) => void;
}

const ID_MAX = 200;
const MAIN_SEQ = /^main:([1-9]\d*)$/;

function checkRequest(req: unknown): ChatReactRequest {
  const r = req as Partial<ChatReactRequest> | null;
  if (typeof r !== "object" || r === null || typeof r.messageId !== "string" || r.messageId === "" || r.messageId.length > ID_MAX
    || typeof r.emoji !== "string" || r.emoji.length > 32 || typeof r.text !== "string" || r.text.length > HOME_POST_MAX_CHARS
    || (r.removed !== undefined && typeof r.removed !== "boolean")) throw new Error("malformed reaction");
  return r as ChatReactRequest;
}

/** `chat.main` = this chat is Home on the main log; `chat.offRecord` = its 🕶 is on now.
 * Rejects only a malformed request; anything that doesn't apply resolves ignored. */
export function buildChatReact(deps: ChatReactDeps) {
  return async (chat: { main: boolean; offRecord: () => boolean }, raw: unknown): Promise<ReactionOutcome> => {
    const req = checkRequest(raw);
    if (req.removed) return { ignored: "removed" };
    const emoji = parseReactionEmoji(req.emoji);
    if (!emoji) return { ignored: "unknown" };
    // Off the record: no Seed or history line from this chat. ✅ only closes a Seed, ⏰ only snoozes.
    if (chat.offRecord() && emoji !== "check" && emoji !== "alarm") return { ignored: "forbidden" };
    const log = chat.main ? deps.mainLog() : undefined;
    let text = req.text;
    if (req.messageId.startsWith("main:")) {
      // A DM row is Home's only, and its excerpt is the log's text, never the request's. Re-read on
      // every call, so a binding whose seq compaction took never short-circuits the check.
      const dm = log && mainDmBeanText(deps.dbFile, Number(MAIN_SEQ.exec(req.messageId)?.[1]));
      if (dm === undefined) return { ignored: "no-verb" };
      if (!lookupBeanMessage(deps.dbFile, "desktop", req.messageId)) recordBeanMessage(deps.dbFile, "desktop", [req.messageId], { kind: "reply" });
      text = dm;
    } else if (!log) {
      // A task chat has no Home posts and no history on the core: only 🌱 applies there.
      if (emoji !== "seedling") return { ignored: "no-verb" };
    } else if (!lookupBeanMessage(deps.dbFile, "desktop", req.messageId) && log.hasTurn(MAIN_CONVERSATION_ID, req.messageId, "assistant")) {
      recordBeanMessage(deps.dbFile, "desktop", [req.messageId], { kind: "reply" });
    }
    const name = deps.personaName();
    return dispatchReaction({
      surface: "desktop",
      conversationId: log ? MAIN_CONVERSATION_ID : "desktop",
      messageId: req.messageId,
      emoji: req.emoji,
      actor: { id: OWNER_SUBJECT, name: "the owner" },
      target: async () => ({ text, authorName: name }),
    }, {
      dbFile: deps.dbFile,
      roleOf: () => "owner",
      ...(deps.plantSeed ? { plantSeed: deps.plantSeed } : {}),
      ...(deps.remindersFile ? { remindersFile: deps.remindersFile } : {}),
      appendTurn: (id, turn, opts) => {
        if (!log || id !== MAIN_CONVERSATION_ID) throw new Error("no history for this chat");
        return log.append(id, turn, { ...opts, surface: "desktop" });
      },
      ...(deps.onError ? { onError: deps.onError } : {}),
    });
  };
}
