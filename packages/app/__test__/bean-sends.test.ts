// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RoomMeta } from "@bean/host";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { useBeanSends } from "../src/renderer/components/chat/bean-sends.js";
import type { Refill } from "../src/renderer/components/chat/chat-session-util.js";
import type { RoomLink, RoomView } from "../src/renderer/components/chat/room-view.js";

// #1953: a window that holds only a room's tail, and a message whose answer the connection took.
const CHAT = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
const view = (hasMoreBefore: boolean, ...held: string[]): RoomView => ({
  cursor: { chatId: CHAT, incarnation: "i", rev: 5 }, items: held.map((id) => ({ kind: "user", id, text: id }) as ChatItem), meta: { queue: [] } as unknown as RoomMeta, hasMoreBefore, totalCount: 9,
});
let root: HTMLDivElement;
let bean: ReturnType<typeof useBeanSends>;
let now: RoomView;
let reach: ReturnType<typeof vi.fn<RoomLink["reach"]>>;
let back: Refill[];

beforeEach(async () => {
  root = document.createElement("div");
  back = [];
  now = view(true, "a");
  reach = vi.fn<RoomLink["reach"]>();
  (window as unknown as { bean: unknown }).bean = { roomSend: async () => { throw new Error("Lost the connection to me@box."); } };
  const room = { view: () => now, reach } as unknown as RoomLink;
  const Host = (): null => {
    bean = useBeanSends({
      room, mountId: "m", meta: () => now.meta, items: () => now.items, chat: () => CHAT, viaRoom: (_id, r) => r, about: () => ({}), create: () => undefined, note: () => undefined,
      refill: (r) => { back.push(r); }, say: () => {}, composer: () => ({ images: 0, quote: false }),
    });
    return null;
  };
  await act(async () => { render(h(Host, {}), root); });
  await act(async () => { bean.send({ id: "mine", text: "hello", source: "typed" }); });
  await vi.waitFor(() => expect(bean.checking()).toBe(true));
});
afterEach(() => { render(null, root); });

it("a message the core took is found above the tail, not handed back", async () => {
  reach.mockImplementation(async () => { now = view(false, "mine", "a"); return true; });
  await act(async () => { await bean.rejoined(view(true, "a")); });
  expect(reach).toHaveBeenCalledWith("mine");
  expect([back, bean.checking()]).toEqual([[], false]);
});

it("one the whole chat doesn't have comes back; one nobody could look for stays Checking…", async () => {
  reach.mockRejectedValueOnce(new Error("Lost the connection to me@box."));
  await act(async () => { await bean.rejoined(now); });
  expect([back, bean.checking()]).toEqual([[], true]);
  reach.mockImplementation(async () => { now = view(false, "z", "a"); return false; });
  await act(async () => { await bean.rejoined(now); });
  expect([back, bean.checking()]).toEqual([[{ text: "hello" }], false]);
});
