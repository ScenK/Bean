import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageImages, type LiveCli } from "@bean/core";
import { OTHER_CHAT, ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import { argsOk, IMAGE_LABEL_MAX, roomStageImageGuard, type RoomStageImage, type RoomStageImageReply, type StagedRef } from "./contract.js";
import { hashOf, saidBy, SENDS_KEPT } from "./room-turns.js";
import type { ClientId } from "./shell-ops.js";

// Images for live agents (#1942): a paste or a drop is written to `<root>/<chatId>`, where the agent reads it by path. A window
// only ever knows an opaque id and the `[Image #N]` it stands for. The files last as long as the chat's room; a chat with no
// room yet has them reserved by the window that staged them. See .memory/project-image-support.md.

export const PRIVATE_IMAGE_REFUSED = "Images can't be sent to agents in an off-the-record chat — turn off private mode or ask Bean instead.";
/** What one chat may stage while it is open. */
export const STAGED_IMAGES_MAX = 100;
export const STAGED_BYTES_MAX = 256 * 1024 * 1024;
const TOO_MANY = "This chat holds too many images for agents. Start a new chat to attach more.";
const CHANGED = "This chat changed. Attach the image again.";
export const stagedGone = (label: number): string => `Image #${label} is no longer here — attach it again.`;

export interface RoomImagesDeps {
  rooms: Pick<ChatRoomStore, "peek" | "open" | "evict" | "allows">;
  /** The chat window `k` works in, or views. */
  chatOf: (k: string) => string | undefined;
  /** Window `k` is off the record, or once was. */
  isPrivate: (k: string) => boolean;
}

/** One opening of a chat's staged images. Replaced, never reused, once its files go: an attempt still writing sees another
 * object in its place and drops its own file. */
interface Stage {
  /** The windows that staged here. With no room yet: the one window that holds the chat's id. */
  holders: Set<string>;
  roomed: boolean;
  /** It went off the record: never again. */
  private: boolean;
  files: Map<string, { label: number; path: string }>;
  /** Attempts still writing included. */
  count: number;
  bytes: number;
  /** The highest label given out. */
  top: number;
  asked: Map<string, { hash: string; reply: Promise<RoomStageImageReply> }>;
}

export function createRoomImages(deps: RoomImagesDeps) {
  const { rooms } = deps;
  const stages = new Map<string, Stage>();
  let root: string | undefined;

  const fresh = (was?: Stage): Stage => ({
    holders: was?.holders ?? new Set(), roomed: was?.roomed ?? false, private: was?.private ?? false, files: new Map(), count: 0, bytes: 0, top: was?.top ?? 0, asked: new Map(),
  });
  /** The refs go first, then the files, before anything else can stage here. */
  const drop = (chatId: string, next?: Stage): void => {
    if (next) stages.set(chatId, next);
    else stages.delete(chatId);
    if (!root) return;
    try { rmSync(join(root, chatId), { recursive: true, force: true }); } catch (err) { console.error("bean: staged images stay until Bean quits", chatId, err); }
  };
  const latch = (chatId: string, s: Stage): void => drop(chatId, { ...fresh(s), private: true });

  /** The room `k` stages for, or none yet. Throws why it can't. */
  const roomFor = (k: string, chatId: string): ChatRoom | undefined => {
    const open = rooms.peek(chatId);
    const room = open ?? rooms.open(chatId);
    if (room && (!rooms.allows(room, k) || deps.chatOf(k) !== chatId)) {
      if (!open) rooms.evict(chatId);
      throw new Error(ROOM_GONE);
    }
    if (!room && ((deps.chatOf(k) ?? chatId) !== chatId || [...stages].some(([id, s]) => !s.roomed && id !== chatId && s.holders.has(k)))) throw new Error(OTHER_CHAT);
    return room;
  };
  /** The chat's stage, reserved for `k` when the chat has no room. */
  const stageFor = (k: string, chatId: string, room: ChatRoom | undefined): Stage => {
    const s = stages.get(chatId) ?? fresh();
    if (!room && s.holders.size > 0 && !s.holders.has(k)) throw new Error(OTHER_CHAT);
    s.roomed = room !== undefined;
    s.holders.add(k);
    stages.set(chatId, s);
    return s;
  };

  const write = async (k: string, req: Extract<RoomStageImage, { do: "stage" }>, room: ChatRoom | undefined, s: Stage): Promise<RoomStageImageReply> => {
    const { chatId, image } = req;
    const isPrivate = (): boolean => stages.get(chatId)?.private === true || room?.ephemeral === true || rooms.peek(chatId)?.ephemeral === true || deps.isPrivate(k);
    if (isPrivate()) return { refused: PRIVATE_IMAGE_REFUSED };
    const bytes = Buffer.byteLength(image.data, "base64");
    if (s.count >= STAGED_IMAGES_MAX || s.bytes + bytes > STAGED_BYTES_MAX) return { refused: TOO_MANY };
    const label = Math.max(s.top + 1, req.minLabel ?? 1);
    if (label > IMAGE_LABEL_MAX) return { refused: TOO_MANY };
    // All of it before the first await, so pastes at the same time share one budget and never a number.
    s.count += 1;
    s.bytes += bytes;
    s.top = label;
    if (room) room.staged = true;
    const undo = (): void => { s.count -= 1; s.bytes -= bytes; };
    let path: string;
    try {
      root ??= mkdtempSync(join(tmpdir(), "bean-images-"));
      [path] = await stageImages([image], join(root, chatId)) as [string];
    } catch (err) {
      undo();
      if (isPrivate()) return { refused: PRIVATE_IMAGE_REFUSED };
      if (stages.get(chatId) !== s) return { refused: CHANGED };
      // A disk error's text holds the path, which a window never learns.
      const own = err instanceof Error && !("code" in err);
      if (!own) console.error("bean: staging an image failed", chatId, err);
      return { refused: `Couldn't attach that image: ${own ? err.message : "Bean couldn't save it — its log says why."}` };
    }
    // The chat may have ended, gone off the record or lost this window while it was written.
    if (isPrivate() || stages.get(chatId) !== s || !s.holders.has(k)) {
      undo();
      await rm(path, { force: true }).catch((err: unknown) => console.error("bean: a refused image stays until Bean quits", chatId, err));
      return { refused: isPrivate() ? PRIVATE_IMAGE_REFUSED : CHANGED };
    }
    const id = randomUUID(); // not the file's name: a window learns nothing of where it is
    s.files.set(id, { label, path });
    return { ok: true, id, label };
  };

  return {
    /** Stages one image, or drops what the chat staged (`invalidate`). The same `clientMsgId` again gets the first answer and does nothing more. */
    request(client: ClientId, k: string, req: RoomStageImage): Promise<RoomStageImageReply> {
      let room: ChatRoom | undefined;
      let s: Stage;
      try {
        room = roomFor(k, req.chatId);
        // Dropping images needs no proof of which opening is meant: the chat may have got its room just now.
        if (req.do === "stage" ? req.incarnation !== room?.incarnation : req.incarnation !== undefined && req.incarnation !== room?.incarnation) return Promise.resolve({ refused: CHANGED });
        s = stageFor(k, req.chatId, room);
      } catch (err) {
        return Promise.resolve({ refused: err instanceof Error ? err.message : String(err) });
      }
      const key = `${client}:${req.clientMsgId}`;
      const hash = hashOf(saidBy(req));
      const before = s.asked.get(key);
      if (before) return before.hash === hash ? before.reply : Promise.resolve({ refused: "That image was already sent as another one." });
      if (req.do === "invalidate") {
        const next = fresh(s);
        if (req.stickyPrivate) next.private = true;
        drop(req.chatId, next);
        const reply = Promise.resolve({ ok: true as const });
        next.asked.set(key, { hash, reply });
        return reply;
      }
      if (!room && (req.create?.incognito || req.create?.notSaved)) {
        latch(req.chatId, s);
        return Promise.resolve({ refused: PRIVATE_IMAGE_REFUSED });
      }
      const reply = write(k, req, room, s).then((r) => {
        if ("refused" in r) s.asked.delete(key); // never kept, so it can be tried again
        return r;
      });
      s.asked.set(key, { hash, reply });
      if (s.asked.size > SENDS_KEPT) s.asked.delete(s.asked.keys().next().value!);
      return reply;
    },
    /** `text` as `agent` gets it: a line with the file's path for each of `refs` it may read. The refs are the labels the user's
     * own words name, so one that only a quote or a skill's text holds stays as it is. */
    expand(k: string, chatId: string | undefined, refs: readonly StagedRef[] | undefined, agent: LiveCli, text: string): { text: string } | { refused: string } {
      const s = chatId === undefined ? undefined : stages.get(chatId);
      const mine = s && (s.roomed || s.holders.has(k)) ? s.files : undefined;
      const lines = new Map<number, string>();
      for (const ref of refs ?? []) {
        if (ref.agent !== undefined && ref.agent !== agent) continue;
        const file = mine?.get(ref.id);
        if (file?.label !== ref.label) return { refused: stagedGone(ref.label) };
        lines.set(ref.label, `[Image #${ref.label}]: ${file.path}`);
      }
      return { text: lines.size ? `${text}\n\n${[...lines].sort(([a], [b]) => a - b).map(([, l]) => l).join("\n")}` : text };
    },
    /** Another window has this chat's id reserved. */
    reservedByOther: (k: string, chatId: string): boolean => {
      const s = stages.get(chatId);
      return s !== undefined && !s.roomed && !s.holders.has(k);
    },
    /** The chat got its room: what its window staged is the room's now. */
    roomMade(room: ChatRoom): void {
      const s = stages.get(room.chatId);
      if (!s) return;
      s.roomed = true;
      room.staged = s.count > 0;
      if (room.ephemeral || s.private) latch(room.chatId, s);
    },
    /** The new room goes with its refused first message (called before it closes): the window has its draft back, images included. */
    unmade(chatId: string): void {
      const s = stages.get(chatId);
      if (s && s.holders.size > 0) s.roomed = false;
    },
    /** The chat's room closed. */
    closed(chatId: string): void {
      if (stages.get(chatId)?.roomed) drop(chatId);
    },
    /** The chat goes off the record, for good. */
    goPrivate(chatId: string): void {
      const s = stages.get(chatId);
      if (s) latch(chatId, s);
    },
    /** `k` holds images for a chat that has no room yet: a reloaded page comes back for them. */
    holdsDraft: (k: string): boolean => [...stages.values()].some((s) => !s.roomed && !s.private && s.count > 0 && s.holders.has(k)),
    /** Window `k` is gone. A room keeps its files while it is open, but isn't kept open for them. */
    release(k: string): void {
      for (const [chatId, s] of stages) {
        if (!s.holders.delete(k) || s.holders.size > 0) continue;
        const room = rooms.peek(chatId);
        if (!s.roomed) drop(chatId);
        else if (room) room.staged = false;
      }
    },
    /** The host quits (synchronous, like its other teardowns). */
    dropAll(): void {
      stages.clear();
      if (root) rmSync(root, { recursive: true, force: true });
    },
  };
}

export function buildRoomImageHandler(images: Pick<ReturnType<typeof createRoomImages>, "request">, key: (client: ClientId, mountId: unknown) => string) {
  return async (client: ClientId, req: RoomStageImage): Promise<RoomStageImageReply> => {
    if (!argsOk([roomStageImageGuard], [req])) throw new Error("malformed room request");
    return images.request(client, key(client, req.mountId), req);
  };
}
