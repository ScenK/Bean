import { useEffect, useRef, useState } from "preact/hooks";
import type { DeviceKind, ImageAttachment, LiveCli } from "@bean/core";
import { queuedRow } from "@bean/core/chat-transcript";
import type { RoomMeta, RoomQueued, RoomSend } from "@bean/host";
import { MAX_IMAGES_PER_MESSAGE, type ChatItem, type ChatQuote, type PinnedPdf } from "../../shared/chat-types.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import { DEVICES } from "./card-draft.js";
import type { Refill } from "./chat-session-util.js";
import type { RoomLink, RoomView } from "./room-view.js";

// What this page sent Bean (#1923): the core runs the turns and holds the queue, and shares both with every window. Kept here is only
// what a message needs to come back to the composer: that this page sent it, and its pictures. See .memory/convention-bean-queued-messages.md.

/** A message for Bean, as the user meant it. */
export interface BeanSend {
  text: string; source: "typed" | "skill"; display?: string; quote?: ChatQuote; images?: ImageAttachment[];
  /** Its row is shared with these agents, and has this id already. */
  coRecipients?: LiveCli[]; id?: string;
  cardId?: string; retryRowId?: string;
  /** Names the document you see attached. */
  withDoc?: boolean;
}
/** `sending` = the core hasn't answered; `sent` = it has, and may still hand it back; `checking` = its answer was lost; `unsent` = only here. */
interface Mine extends BeanSend { id: string; state: "sending" | "sent" | "checking" | "unsent"; at?: { incarnation: string; rev: number }; pulling?: true;
  /** The core has been asked: until then a Stop takes it back here. */
  asked?: true }
/** The document Bean reads with each message. `sent` = a turn has it; `id` = the core's, once it is there; no `data` = not from this page. */
export type Pinned = PinnedPdf & { sent: boolean; id?: string };
/** What a "Not sent" line offers. */
export interface UnsentActions { edit: boolean }

const imagesOf = (m: { images?: ImageAttachment[]; imageCount?: number }): number => m.images?.length ?? m.imageCount ?? 0;

export function useBeanSends(on: {
  room: RoomLink; mountId: string; meta: () => RoomMeta | undefined; items: () => readonly ChatItem[];
  /** The chat a message goes to, named after its first one. */
  chat: (title: string) => string;
  viaRoom: <T>(chatId: string, request: Promise<T>) => Promise<T>;
  /** What a message says of itself and its chat as it goes out. */
  about: () => Pick<RoomSend, "effort" | "bindingGeneration">;
  /** What the chat starts with, while the core still needs it. */
  create: () => RoomSend["create"];
  /** The chat's note link on its way to the room. */
  note: () => Promise<void> | undefined;
  refill: (back: Refill) => void;
  say: (text: string, tone: "info" | "error") => void;
  /** What the composer holds: images, and whether a reply is staged. */
  composer: () => { images: number; quote: boolean };
}) {
  const [, setVersion] = useState(0);
  const changed = (): void => setVersion((n) => n + 1);
  const mine = useRef(new Map<string, Mine>()).current;
  const put = (m: Mine): void => { mine.set(m.id, m); changed(); };
  const drop = (id: string): void => { if (mine.delete(id)) changed(); };
  const queue = (): readonly RoomQueued[] => on.meta()?.queue ?? [];
  /** One at a time, in the order typed: each may first attach a document or tell a note link. */
  const line = useRef<Promise<unknown>>(Promise.resolve());

  const [stopping, setStopping] = useState<string | undefined>(undefined);
  const stoppingRef = useRef<string | undefined>(undefined);
  const setStop = (id: string | undefined): void => { stoppingRef.current = id; setStopping(id); };

  const back = (list: readonly BeanSend[]): void => {
    if (list.length === 0) return;
    const images = list.flatMap((m) => m.images ?? []);
    const quote = list.find((m) => m.quote)?.quote;
    on.refill({ text: list.map((m) => m.text).join("\n\n"), ...(images.length ? { images } : {}), ...(quote ? { quote } : {}) });
  };
  /** Those of `list` that fit beside the draft. */
  const fitting = <T extends { images?: ImageAttachment[]; imageCount?: number; quote?: ChatQuote }>(list: readonly T[], empty = false): T[] => {
    const { images, quote } = empty ? { images: 0, quote: false } : on.composer();
    let room = MAX_IMAGES_PER_MESSAGE - images;
    let free = !quote;
    return list.filter((m) => {
      if (imagesOf(m) > room || (m.quote && !free)) return false;
      room -= imagesOf(m);
      if (m.quote) free = false;
      return true;
    });
  };
  /** The core doesn't have these: back to the composer, or "Not sent" beside a draft they don't fit. */
  const giveBack = (list: readonly Mine[]): void => {
    const fit = new Set(fitting(list));
    for (const m of list) {
      if (fit.has(m)) mine.delete(m.id);
      else mine.set(m.id, { ...m, state: "unsent", pulling: undefined });
    }
    back(list.filter((m) => fit.has(m)));
    changed();
  };
  const wordsOnly = (m: BeanSend): boolean => m.source === "typed" && !m.coRecipients && m.retryRowId === undefined;

  // --- The pinned document (#731, #1628). ---
  const [pdf, setPdfState] = useState<Pinned | undefined>(undefined);
  const pdfRef = useRef<Pinned | undefined>(undefined);
  const setPdf = (p: Pinned | undefined): void => { pdfRef.current = p; setPdfState(p); };
  const pinning = useRef<{ data: string; done: Promise<string | undefined> } | undefined>(undefined);
  /** Gives the core the document; resolves to why it couldn't. */
  const pin = (chatId: string): Promise<string | undefined> => {
    const doc = pdfRef.current;
    if (!doc || doc.id !== undefined || !doc.data) return Promise.resolve(undefined);
    if (pinning.current?.data === doc.data) return pinning.current.done;
    const now = (): boolean => pdfRef.current?.data === doc.data;
    const done = window.bean.roomDocument({ chatId, mountId: on.mountId, pin: { data: doc.data, filename: doc.filename } })
      .then((r) => {
        if ("refused" in r) { if (now()) setPdf(undefined); return `${doc.filename} was unpinned: ${r.refused}`; }
        if (now()) setPdf({ ...pdfRef.current!, id: r.document?.id });
        return undefined;
      }, (err: unknown) => `${doc.filename} couldn't be attached: ${stripIpcPrefix(err)}`)
      .finally(() => { if (pinning.current === own) { pinning.current = undefined; takeDoc(on.meta()?.document); } });
    const own = pinning.current = { data: doc.data, done };
    return done;
  };
  const unpin = (): void => {
    const doc = pdfRef.current;
    setPdf(undefined);
    const chatId = on.room.view()?.cursor.chatId;
    if (!doc || chatId === undefined || (doc.id === undefined && !pinning.current)) return;
    pinning.current = undefined;
    window.bean.roomDocument({ chatId, mountId: on.mountId, pin: null }).then((r) => { if ("refused" in r) on.say(r.refused, "error"); }, (err: unknown) => on.say(stripIpcPrefix(err), "error"));
  };
  const attach = (doc: PinnedPdf): void => {
    setPdf({ ...doc, sent: false });
    const chatId = on.room.view()?.cursor.chatId;
    if (chatId !== undefined) void pin(chatId).then((why) => { if (why !== undefined) on.say(why, "error"); }); // a new chat's goes with its first message
  };
  /** The room's document is the chat's: one attached elsewhere or before a reload shows, one that is gone goes. */
  const takeDoc = (doc: RoomMeta["document"], restarted = false): void => {
    const own = pdfRef.current;
    if (pinning.current || own?.id === doc?.id) return;
    if (doc) { setPdf({ filename: doc.name, size: doc.size, path: "", data: "", sent: true, id: doc.id }); return; }
    setPdf(undefined);
    if (restarted) on.say(`${own!.filename} was unpinned because Bean restarted. Drop it again.`, "info");
  };

  /** A message that named the document was answered. Refused, and the core has another one or none: the next send attaches this one again. */
  const docAnswered = (documentId: string | undefined, took: boolean): void => {
    const doc = pdfRef.current;
    if (!doc || documentId === undefined || doc.id !== documentId) return;
    if (took) { if (!doc.sent) setPdf({ ...doc, sent: true }); } else if (on.meta()?.document?.id !== documentId) setPdf({ ...doc, id: undefined });
  };

  // --- Sending. ---
  const refused = (m: Mine, why: string, by?: DeviceKind): void => {
    if (!mine.delete(m.id)) return; // stopped meanwhile
    on.say(by ? `Confirmed on ${DEVICES[by]}` : why, by ? "info" : "error");
    if (wordsOnly(m)) giveBack([m]); else changed();
  };
  const go = async (m: Mine, chatId: string): Promise<void> => {
    // The note link goes first, as Bean reads the chat's note as saved.
    await on.note();
    const held = m.withDoc ? await pin(chatId) : undefined;
    if (held !== undefined) { refused(m, held); return; }
    if (!mine.has(m.id)) return; // stopped before it went out
    mine.set(m.id, { ...m, asked: true });
    const { coRecipients, display, quote, images, cardId, retryRowId } = m;
    const documentId = m.withDoc ? pdfRef.current?.id : undefined;
    const create = on.create();
    const request = window.bean.roomSend({
      chatId, mountId: on.mountId, clientMsgId: m.id, message: m.text, source: m.source, ...on.about(),
      ...(display ? { display } : {}), ...(quote ? { quote } : {}), ...(images?.length ? { images } : {}), ...(coRecipients?.length ? { coRecipients } : {}),
      ...(cardId ? { cardId } : {}), ...(retryRowId ? { retryRowId } : {}), ...(documentId ? { documentId } : {}),
      ...(create ? { create } : {}),
    });
    try {
      const r = await on.viaRoom(chatId, request);
      if ("refused" in r) {
        docAnswered(documentId, false);
        refused(m, r.refused, r.actedBy);
        return;
      }
      docAnswered(documentId, true);
      put({ ...m, state: "sent", at: r });
      settle(on.room.view());
    } catch (err) {
      if (isConnectionLost(err)) put({ ...m, state: "checking" }); // it may have arrived: the next view of the room says
      else refused(m, stripIpcPrefix(err));
    }
  };
  const send = (what: BeanSend): void => {
    const text = what.text.trim();
    if (!text || (what.cardId !== undefined && [...mine.values()].some((m) => m.cardId === what.cardId))) return;
    const m: Mine = { ...what, text, id: what.id ?? crypto.randomUUID(), state: "sending" };
    const chatId = on.chat(m.display ?? text);
    if (m.images?.length) on.room.picture(m.id, m.images.map((i) => `data:${i.mimeType};base64,${i.data}`));
    put(m);
    line.current = line.current.then(() => go(m, chatId)).catch((err: unknown) => refused(m, stripIpcPrefix(err)));
  };

  /** What became of this page's messages, as the room shows it. `asked` = the view is an answer to a question put after the connection was lost. */
  const settle = (view: RoomView | undefined, asked = false): void => {
    const waiting = new Map((view?.meta.queue ?? []).map((q) => [q.id, q]));
    const rows = new Set(view?.items.map((it) => it.id));
    const lost: Mine[] = [];
    for (const m of [...mine.values()]) {
      if (m.state === "sending" || m.state === "unsent" || waiting.has(m.id)) {
        if (m.state === "checking") mine.set(m.id, { ...m, state: "sent" });
        continue;
      }
      if (m.state === "sent") {
        const seen = view ? m.at === undefined || view.cursor.incarnation !== m.at.incarnation || view.cursor.rev >= m.at.rev : asked;
        if (seen && !m.pulling) mine.delete(m.id);
        continue;
      }
      if (!asked && !rows.has(m.id)) continue;
      mine.delete(m.id);
      if (rows.has(m.id) && !m.coRecipients) continue;
      if (wordsOnly(m)) lost.push(m);
      else if (m.source === "skill" && m.cardId === undefined && m.retryRowId === undefined) on.say(`${m.display ?? "That"} wasn't sent. Try it again.`, "error");
      // A row it shares, a card or a Try again says itself whether Bean took it.
    }
    if (lost.length > 0) giveBack(lost);
    changed();
    takeBack();
  };

  /** Takes this page's own messages out of the core's queue, back to the composer: those the core won't send by itself, or with
   * `all` the waiting ones too. One is only put back once the core let it go, so it can't be in both places. */
  const takeBack = ({ all = false, empty = false } = {}): void => {
    const chatId = on.room.view()?.cursor.chatId;
    if (chatId === undefined) return;
    const local = [...mine.values()].filter((m) => m.state === "unsent");
    const own = queue().flatMap((q) => {
      const m = mine.get(q.id);
      return m && !m.pulling && !q.coRecipients && (q.unsent || all) ? [m] : [];
    });
    const coming = [...mine.values()].filter((m) => m.pulling); // on their way back already: their place is taken
    const fit = new Set(fitting([...coming, ...local, ...own], empty));
    const pull = own.filter((m) => fit.has(m));
    for (const m of pull) mine.set(m.id, { ...m, pulling: true });
    const ready = local.filter((m) => fit.has(m));
    if (empty && ready.length > 0) { for (const m of ready) mine.delete(m.id); back(ready); changed(); }
    if (pull.length === 0) return;
    void Promise.all(pull.map(async (m) => {
      try {
        if ("ok" in await window.bean.roomQueue({ chatId, id: m.id, do: "cancel" })) return [{ ...m, pulling: undefined }];
        mine.delete(m.id); // it started, or another window took it
      } catch (err) {
        if (isConnectionLost(err)) mine.set(m.id, { ...m, state: "checking" });
        else mine.set(m.id, { ...m, state: "sent" });
      }
      return [];
    })).then((got) => giveBack(got.flat()));
  };

  /** Rows for what no transcript row shows yet: messages that wait, that weren't sent, or that nobody can tell of. */
  const rows = (): { items: ChatItem[]; actions: ReadonlyMap<string, UnsentActions> } => {
    const have = new Set(on.items().map((it) => it.id));
    const actions = new Map<string, UnsentActions>();
    const out: ChatItem[] = [];
    const line = (id: string, text: string, tone: "info" | "error"): void => void out.push({ kind: "status", id: `${id}:unsent`, text, tone });
    const listed = queue();
    for (const q of listed) {
      if (have.has(q.id) || q.coRecipients) continue;
      const { imageCount, unsent, ...m } = q;
      const images = mine.get(q.id)?.images;
      out.push({ ...queuedRow({ ...m, ...(images ? { images } : {}) }, !unsent), ...(imageCount && !images ? { imageCount } : {}) } as ChatItem);
      if (!unsent || mine.get(q.id)?.pulling) continue;
      line(q.id, "Not sent", "error");
      actions.set(`${q.id}:unsent`, { edit: !imageCount || images !== undefined });
    }
    for (const m of mine.values()) {
      if (have.has(m.id) || listed.some((q) => q.id === m.id) || !(m.state === "checking" || m.state === "unsent") || !wordsOnly(m)) continue;
      out.push(queuedRow({ id: m.id, text: m.text, ...(m.images ? { images: m.images } : {}), ...(m.quote ? { quote: m.quote } : {}) }, false));
      if (m.state === "checking") { line(m.id, "Checking…", "info"); continue; }
      line(m.id, "Not sent", "error");
      actions.set(`${m.id}:unsent`, { edit: true });
    }
    return { items: out, actions };
  };
  /** A "Not sent" line's button. */
  const act = async (rowId: string, what: "resend" | "edit" | "remove"): Promise<void> => {
    const id = rowId.replace(/:unsent$/, "");
    const own = mine.get(id);
    const q = queue().find((x) => x.id === id);
    if (what === "edit" && fitting([(own ?? q)!]).length === 0) { on.say("Send or clear the draft's images and reply first, then Edit.", "info"); return; }
    if (q) {
      const chatId = on.room.view()?.cursor.chatId;
      if (chatId === undefined) return;
      const words: Mine = { ...(own ?? { id, source: "typed" as const, text: q.text, ...(q.quote ? { quote: q.quote } : {}) }), state: "sent" };
      try {
        const r = await window.bean.roomQueue({ chatId, id, do: what === "resend" ? "resend" : "cancel" });
        if ("refused" in r) { on.say(r.refused, "error"); return; }
      } catch (err) {
        // The core may have let it go: the next view of the room says, and the words come back then.
        if (what === "edit" && isConnectionLost(err)) put({ ...words, state: "checking" });
        else on.say(stripIpcPrefix(err), "error");
        return;
      }
      if (what !== "resend") drop(id);
      if (what === "edit") giveBack([words]);
      return;
    }
    if (!own || own.state !== "unsent") return;
    drop(id);
    if (what === "edit") giveBack([own]);
    else if (what === "resend") send({ text: own.text, source: own.source, ...(own.quote ? { quote: own.quote } : {}), ...(own.images ? { images: own.images } : {}) });
  };

  const sending = (): Mine | undefined => [...mine.values()].find((m) => m.state === "sending");
  const busy = (): boolean => on.meta()?.turn !== undefined || sending() !== undefined || queue().some((q) => !q.unsent) || on.items().some((it) => it.kind === "working");
  /** Bean's turn, for Stop: the core's, or this page's message on its way there. */
  const turn = (): { id: string; stopping: boolean } | undefined => {
    const t = on.meta()?.turn;
    const id = t?.id ?? sending()?.id;
    return id === undefined ? undefined : { id, stopping: t?.stopping === true || stopping === id };
  };
  const stop = (): void => {
    const t = turn();
    const m = t && mine.get(t.id);
    if (m?.state === "sending" && !m.asked) { // it still waits for its document or note link
      mine.delete(m.id);
      if (wordsOnly(m)) giveBack([m]); else { on.say("Stopped before it was sent.", "info"); changed(); }
      return;
    }
    const chatId = on.room.view()?.cursor.chatId ?? (t && mine.has(t.id) ? on.chat(mine.get(t.id)!.text) : undefined);
    if (!t || t.stopping || stoppingRef.current === t.id || chatId === undefined) return;
    setStop(t.id);
    window.bean.roomStop({ chatId, turnId: t.id }).then((r) => { if ("refused" in r) setStop(undefined); }, (err: unknown) => { setStop(undefined); on.say(stripIpcPrefix(err), "error"); });
  };
  /** Everything that waits is dropped: a chat that ends with its window. */
  const cancelAll = async (): Promise<void> => {
    const chatId = on.room.view()?.cursor.chatId;
    const ids = queue().map((q) => q.id);
    mine.clear();
    changed();
    if (chatId !== undefined) await Promise.allSettled(ids.map((id) => window.bean.roomQueue({ chatId, id, do: "cancel" })));
  };
  /** The words still waiting here or in the core, for a chat that is gone. */
  const left = (): BeanSend[] => {
    const waiting = queue().filter((q) => !q.coRecipients);
    return [...waiting.map((q) => mine.get(q.id) ?? { text: q.text, source: "typed" as const, ...(q.quote ? { quote: q.quote } : {}) }),
      ...[...mine.values()].filter((m) => wordsOnly(m) && m.state !== "sent" && !waiting.some((q) => q.id === m.id))];
  };
  useEffect(() => { if (stopping !== undefined && turn()?.id !== stopping) setStop(undefined); });

  return {
    docAnswered,
    /** Before a message Bean shares with agents (agent-sends.ts): what was typed for Bean first is out, and the core has the note and the document. */
    ready: async (chatId: string, withDoc: boolean): Promise<{ documentId?: string } | { refused: string }> => {
      await line.current;
      await on.note();
      const refused = withDoc ? await pin(chatId) : undefined;
      if (refused !== undefined) return { refused };
      const documentId = withDoc ? pdfRef.current?.id : undefined;
      return documentId === undefined ? {} : { documentId };
    },
    send, stop, takeBack, rows, act, cancelAll, left, turn, busy,
    /** Something typed here isn't with the core yet: it would go with the window. */
    unaccepted: (): boolean => [...mine.values()].some((m) => m.state !== "sent"),
    /** Something here still has to go, or come back. */
    waiting: (): boolean => mine.size > 0 || queue().length > 0,
    checking: (): boolean => [...mine.values()].some((m) => m.state === "checking"),
    onRoom: (v: RoomView, was: RoomView | undefined): void => {
      if (v.meta !== was?.meta) takeDoc(v.meta.document, was !== undefined && was.cursor.incarnation !== v.cursor.incarnation);
      settle(v);
    },
    /** The chat was asked for afresh after a lost connection: `view` = what it is now; none = there is no such chat. */
    rejoined: async (view: RoomView | undefined): Promise<void> => {
      // Of a tail, a message it doesn't show may be further up: look there before calling it lost. Can't tell = still "Checking…".
      for (const m of view?.hasMoreBefore ? [...mine.values()] : []) {
        if (m.state !== "checking" || queue().some((q) => q.id === m.id)) continue;
        if (await on.room.reach(m.id).catch(() => undefined) === undefined) { settle(on.room.view()); return; }
      }
      settle(view && on.room.view(), true);
    },
    pdf, pdfRef, setPdf, attach, unpin,
  };
}
