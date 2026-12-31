// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { BusyItem } from "@bean/host";
import { createChatClose } from "../src/chat-close.js";
import type { ChatCloseRequest } from "../src/channels.js";
import { createCoreSwitch, withDevices } from "../src/core-switch.js";
import { switchCard } from "../src/renderer/components/chat/ChatWindow.js";

// What leaving this Mac's core means for its other devices (#1977).
const phone = { id: "key:p", name: "iPhone", connected: true };
const pad = { id: "key:t", name: "iPad", connected: true };
const secret = { chatId: "c1", owner: "key:p", name: "iPhone", work: "an iPhone" };
const agent: BusyItem = { kind: "live", name: "Claude Code · bean", ids: ["live:1"] };
const card = (items: BusyItem[], terminals = 0) => switchCard({ items, to: "studio" }, terminals);

describe("withDevices", () => {
  it("a device that is here, and a private chat even of one that isn't", () => {
    expect(withDevices([agent], [phone, { ...pad, connected: false }], [])).toEqual([agent, { kind: "device", name: "iPhone", ids: ["key:p"] }]);
    expect(withDevices([], [{ ...phone, connected: false }], [secret])).toEqual([{ kind: "private", name: "iPhone", ids: ["private:c1"] }]);
  });

  it("a private chat's own reply isn't counted beside it; this Mac's private work is", () => {
    const reply = { kind: "chat", name: "(private, on an iPhone)", ids: ["private:x@1"] };
    const mine = { kind: "chat", name: "(private, on Studio)", ids: ["private:y@1"] };
    expect(withDevices([reply, mine], [], [secret]).map((b) => b.ids[0])).toEqual(["private:y@1", "private:c1"]);
  });
});

describe("the switch card", () => {
  it("only an idle device", () => {
    expect(card(withDevices([], [phone], []))).toEqual({ title: "iPhone is connected to this Mac. Switching disconnects it.", stop: "Switch anyway" });
    expect(card(withDevices([], [phone, pad], [])).title).toBe("iPhone and iPad are connected to this Mac. Switching disconnects them.");
  });
  it("only a private chat", () => {
    expect(card(withDevices([], [phone], [secret]))).toEqual({ title: "Switching to studio ends a private chat on iPhone.", stop: "End & switch" });
    expect(card(withDevices([], [phone, pad], [secret])).title).toBe("Switching to studio ends a private chat on iPhone. Also disconnects iPad.");
  });
  it("work as well", () => {
    expect(card(withDevices([agent], [phone], []))).toEqual({ title: "Switching to studio stops 1 agent on this Mac. Also disconnects iPhone.", stop: "Stop & switch" });
    expect(card(withDevices([agent], [phone], [secret]))).toEqual({ title: "Switching to studio stops 1 agent on this Mac and ends a private chat on iPhone.", stop: "Stop & switch" });
    expect(card(withDevices([], [phone], []), 1).title).toBe("Switching to studio stops 1 terminal command on this Mac. Also disconnects iPhone.");
  });
});

describe("the switch with devices", () => {
  const world = (busy: BusyItem[]) => {
    const sent: ChatCloseRequest[] = [];
    const chat = createChatClose(7, { send: (r) => { sent.push(r); }, hide: vi.fn(), show: vi.fn(), close: vi.fn(), destroy: vi.fn(), crashed: vi.fn(), quitting: () => false });
    const w = { busy, sent, chat: chat as typeof chat | undefined, log: [] as string[], fail: false, save: () => {} };
    const sw = createCoreSwitch<number>({
      busy: () => w.busy, label: () => "studio", selected: () => "local", chat: () => w.chat,
      fence: (on) => { w.log.push(on ? "fence" : "open"); },
      select: () => new Promise((resolve, reject) => { w.log.push("save"); w.save = () => (w.fail ? reject(new Error("disk full")) : resolve()); }),
      openForReview: () => undefined, front: vi.fn(), restart: () => { w.log.push("restart"); }, failed: vi.fn(), quitting: () => false,
    });
    return { w, sw, mount: () => { chat.mount(7); } };
  };

  it("a device that only connected meanwhile isn't asked about again; a new private chat is", async () => {
    const { w, sw, mount } = world(withDevices([agent], [], []));
    mount();
    void sw.to("r");
    w.busy = withDevices([agent], [phone], [secret]);
    expect(await sw.approve(7, w.sent.at(-1)!.requestId)).toBe(false);
    expect(w.sent.at(-1)!.host!.items).toEqual(w.busy);
    w.busy = withDevices([agent], [phone, pad], [secret]);
    const ok = sw.approve(7, w.sent.at(-1)!.requestId);
    w.save();
    expect(await ok).toBe(true);
  });

  it("nothing new starts from a device while the pick is saved, the no-card path too; a failed save lets them in again", async () => {
    const { w, sw } = world([]);
    w.chat = undefined; // no window
    const out = sw.to("r");
    expect(w.log).toEqual(["fence", "save"]);
    w.save();
    expect(await out).toBe("restarting");
    expect(w.log).toEqual(["fence", "save", "restart"]);

    const bad = world([]);
    bad.w.chat = undefined;
    bad.w.fail = true;
    const failed = bad.sw.to("r");
    bad.w.save();
    expect(await failed).toBe("failed");
    expect(bad.w.log).toEqual(["fence", "save", "open"]);
  });
});
