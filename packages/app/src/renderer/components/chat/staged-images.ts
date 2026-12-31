import { useRef } from "preact/hooks";
import type { ImageAttachment, LiveCli } from "@bean/core";
import type { RoomCursor, RoomStageImage, StagedRef } from "@bean/host";
import type { ChatItem } from "../../shared/chat-types.js";
import { dataUrlToAttachment } from "../../shared/note-images.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { imageLabel, mappedImageLabels, nextImageNumber, type LabeledImage } from "./agent-mode.js";

// The images a chat's agents get (#628, #1942): the core keeps the file, this window the `[Image #N]` it is written as and the
// id a send names it by. Never a path. See .memory/project-image-support.md.

/** A staged image that goes with an unsent draft. */
export interface DraftImage extends LabeledImage { label: number }

const byLabel = (text: string, labels: ReadonlyMap<number, LabeledImage>): DraftImage[] =>
  mappedImageLabels(text, labels).map((label) => ({ label, ...labels.get(label)! }));

/** The images `own` (the user's words, never a quote or a skill's text) names, for a send. `shared` = the ones staged for every
 * agent the message goes to; the others only the agent they were attached for may read. Undefined = every one is for every agent. */
export const stagedRefs = (own: string, labels: ReadonlyMap<number, LabeledImage>, shared?: readonly number[]): StagedRef[] =>
  byLabel(own, labels).map(({ id, label, agent }) => ({ id, label, ...(shared && !shared.includes(label) ? { agent } : {}) }));

export interface StagedImagesDeps {
  mountId: string;
  /** The chat's room, once there is one. */
  cursor: () => RoomCursor | undefined;
  /** The id a chat with no room will get. */
  coldChat: () => string;
  offRecord: () => { incognito?: true; notSaved?: true };
  items: () => readonly ChatItem[];
  /** Why the core can't stage images, or undefined. */
  blocked: () => string | undefined;
  say: (text: string) => void;
}

export function useStagedImages(deps: StagedImagesDeps) {
  const on = useRef(deps);
  on.current = deps;
  // Chat-scoped and never cleared on send, so a handed-back text still resolves.
  const labels = useRef(new Map<number, LabeledImage>()).current;
  const where = (): Pick<RoomStageImage, "chatId" | "incarnation" | "mountId" | "clientMsgId"> => {
    const at = on.current.cursor();
    return { ...(at ? { chatId: at.chatId, incarnation: at.incarnation } : { chatId: on.current.coldChat() }), mountId: on.current.mountId, clientMsgId: crypto.randomUUID() };
  };
  /** Stages `image` for `agent` and returns its `[Image #N]`; `composer` = the text it lands in. Throws why not, for the user. */
  const stage = async (image: ImageAttachment, composer: string, agent: LiveCli): Promise<string> => {
    const no = on.current.blocked();
    if (no !== undefined) throw new Error(no);
    const at = where();
    const r = await window.bean.roomStageImage({
      ...at, do: "stage", image, minLabel: nextImageNumber(on.current.items(), composer, labels), ...(at.incarnation ? {} : { create: on.current.offRecord() }),
    }).catch((err: unknown) => ({ refused: `Couldn't attach that image: ${stripIpcPrefix(err)}` }));
    if (!("id" in r)) throw new Error("refused" in r ? r.refused : "Couldn't attach that image.");
    labels.set(r.label, { id: r.id, agent, preview: `data:${image.mimeType};base64,${image.data}` });
    return imageLabel(r.label);
  };
  return {
    labels, stage,
    /** A chat with no room yet went off the record: the core drops what was staged for it, and takes no more. */
    invalidate: (): void => {
      if (on.current.blocked() !== undefined) return; // it holds none
      window.bean.roomStageImage({ ...where(), do: "invalidate", stickyPrivate: true }).then((r) => ("refused" in r ? r.refused : undefined), stripIpcPrefix)
        .then((why) => { if (why !== undefined) on.current.say(`Images attached before may stay on the core until this chat closes: ${why}`); });
    },
    /** What `text` names, to go along to another chat. */
    inDraft: (text: string): DraftImage[] => byLabel(text, labels),
    /** A draft from another chat: its images are staged again for this one, and its labels follow. One that can't be keeps its
     * old id, which the core refuses by name rather than send a label that means nothing. */
    adopt: async (text: string, images: readonly DraftImage[]): Promise<string> => {
      const now = new Map<number, string>();
      for (const { label, ...image } of images) {
        const bytes = image.preview ? dataUrlToAttachment(image.preview) : undefined;
        const fresh = bytes && await stage(bytes, text, image.agent).catch(() => undefined);
        if (fresh) { now.set(label, fresh); continue; }
        const n = nextImageNumber(on.current.items(), text, labels);
        labels.set(n, image);
        now.set(label, imageLabel(n));
        on.current.say(`Image #${n} didn't come along to this chat — attach it again.`);
      }
      return text.replace(/\[Image #(\d{1,9})\]/g, (was, n: string) => now.get(Number(n)) ?? was);
    },
    /** This chat's own draft, back after its page reloaded. */
    restore: (images: readonly DraftImage[]): void => { for (const { label, ...image } of images) labels.set(label, image); },
  };
}

/** An unsent draft with staged images, over a page reload: the core keeps the files for the same window (mount) of the same
 * chat. `cold` = the chat has no room yet. No previews: they don't fit in sessionStorage. */
export interface KeptDraft { mountId: string; chatId: string; cold: boolean; text: string; images: DraftImage[] }
const KEPT_KEY = "bean.chat.stagedDrafts";
const kept = (): KeptDraft[] => { try { return JSON.parse(sessionStorage.getItem(KEPT_KEY) ?? "[]") as KeptDraft[]; } catch { return []; } };
export const keepDraft = (d: KeptDraft): void =>
  sessionStorage.setItem(KEPT_KEY, JSON.stringify([...kept().filter((x) => x.chatId !== d.chatId), { ...d, images: d.images.map(({ preview: _p, ...i }) => i) }]));
/** Takes the draft kept for chat `chatId`; no id = the one of the chat that had no room yet. */
export const takeKeptDraft = (chatId?: string): KeptDraft | undefined => {
  const all = kept();
  const d = all.find((x) => (chatId === undefined ? x.cold : x.chatId === chatId));
  if (d) sessionStorage.setItem(KEPT_KEY, JSON.stringify(all.filter((x) => x !== d)));
  return d;
};
