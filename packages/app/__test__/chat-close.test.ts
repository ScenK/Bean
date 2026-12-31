import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatClose } from "../src/chat-close.js";
import { createCoreSwitch, REVIEW_CLAIM_MS } from "../src/core-switch.js";
import type { BusyItem } from "@bean/host";
import type { ChatCloseRequest } from "../src/channels.js";

const WIN = 7; // the chat window's webContents id
const setup = () => {
  const sent: ChatCloseRequest[] = [];
  let quitting = false;
  const deps = {
    send: (req: ChatCloseRequest) => { sent.push(req); },
    hide: vi.fn(), show: vi.fn(), close: vi.fn(), destroy: vi.fn(), crashed: vi.fn(),
    quitting: () => quitting,
  };
  const c = createChatClose(WIN, deps);
  return { c, deps, sent, last: () => sent.at(-1)!, quit: () => { quitting = true; } };
};

// #1439: Cmd+W tucks a busy chat window; a core switch / quit reviews it; only the newest request's
// id, from the chat's own renderer, with a reply its mode permits, is answered.
describe("chat window close coordinator", () => {
  it("reviewing: only once the renderer puts the Keep/Stop card up for the current request (#1440 quit deadline)", () => {
    const { c, last } = setup();
    c.request("review", { run: vi.fn() });
    expect(c.reviewing()).toBe(false); // a hung renderer never gets here
    c.showChatForReview(WIN, last().requestId);
    expect(c.reviewing()).toBe(true);
    c.kept(WIN, last().requestId);
    expect(c.reviewing()).toBe(false);
    c.request("review", { run: vi.fn() });
    c.showChatForReview(WIN, last().requestId);
    c.navigated();
    expect(c.reviewing()).toBe(false);
    // Stop & close: the user chose — before the stop (which can hang) runs, not only at the claim.
    c.request("review", { run: vi.fn() });
    c.showChatForReview(WIN, last().requestId);
    c.stopping(99, last().requestId); // another window's
    expect(c.reviewing()).toBe(true);
    c.stopping(WIN, last().requestId);
    expect(c.reviewing()).toBe(false);
    c.showChatForReview(WIN, last().requestId);
    expect(c.claim(WIN, last().requestId)).toBe(true);
    expect(c.reviewing()).toBe(false);
  });

  it("a native close is held for a tuck request; hideChat tucks, a fresh window (show: false) isn't tucked", () => {
    const { c, deps, last } = setup();
    expect(c.tucked()).toBe(false);
    expect(c.onNativeClose()).toBe(true);
    expect(last()).toEqual({ mode: "tuck", requestId: 1 });
    c.hideChat(WIN, 1);
    expect(deps.hide).toHaveBeenCalledTimes(1);
    expect(c.tucked()).toBe(true);
  });

  it("ignores another window's renderer, a stale id and a reply the mode doesn't permit", () => {
    const { c, deps, last } = setup();
    c.onNativeClose();
    c.hideChat(99, 1); // not the chat window
    c.hideChat(WIN, 2); // no such request
    c.kept(WIN, 1); // Keep working answers only a review
    c.showChatForReview(WIN, 1); // a tuck is never shown for review
    expect(deps.hide).not.toHaveBeenCalled();
    expect(deps.show).not.toHaveBeenCalled();
    c.request("review", { run: vi.fn() });
    c.hideChat(WIN, 1); // the superseded tuck
    c.hideChat(WIN, last().requestId); // hide isn't a review's answer
    expect(deps.hide).not.toHaveBeenCalled();
  });

  it("quit supersedes review supersedes tuck; a repeat coalesces and a weaker one is ignored", () => {
    const { c, sent } = setup();
    c.onNativeClose();
    c.onNativeClose();
    expect(sent).toEqual([{ mode: "tuck", requestId: 1 }]);
    c.request("review", { run: vi.fn() });
    c.onNativeClose(); // Cmd+W while the Keep/Stop card is up
    c.request("quit", { run: vi.fn() });
    c.request("review");
    expect(sent.map((r) => r.mode)).toEqual(["tuck", "review", "quit"]);
    expect(new Set(sent.map((r) => r.requestId)).size).toBe(3);
  });

  it("a re-summon calls off a pending tuck and shows a tucked window", () => {
    const { c, deps, last } = setup();
    c.onNativeClose();
    expect(c.summon()).toBe(false); // not tucked yet: nothing to show
    c.hideChat(WIN, 1); // the late answer can't hide the summoned window
    c.allowClose(WIN, 1);
    expect(deps.hide).not.toHaveBeenCalled();
    expect(deps.close).not.toHaveBeenCalled();

    c.onNativeClose();
    c.hideChat(WIN, last().requestId);
    expect(c.summon()).toBe(true);
    expect(deps.show).toHaveBeenCalledTimes(1);
    expect(c.tucked()).toBe(false);
  });

  it("review: shown for its card; Keep working calls the switch off; Stop & close runs it once closed", () => {
    const { c, deps, last } = setup();
    c.onNativeClose();
    c.hideChat(WIN, 1);
    const first = { run: vi.fn(), kept: vi.fn() };
    c.request("review", first);
    c.showChatForReview(WIN, last().requestId);
    expect(deps.show).toHaveBeenCalledTimes(1);
    expect(c.tucked()).toBe(false);
    c.kept(WIN, last().requestId);
    expect(first.kept).toHaveBeenCalledTimes(1);

    const second = { run: vi.fn(), kept: vi.fn() };
    c.request("review", second);
    c.allowClose(WIN, last().requestId);
    expect(deps.close).toHaveBeenCalledTimes(1);
    expect(c.onNativeClose()).toBe(false); // the re-issued close passes through
    c.closed();
    expect(second.run).toHaveBeenCalledTimes(1);
    expect(second.kept).not.toHaveBeenCalled();
  });

  it("a newer switch supersedes an older one's wait (kept), and a close the renderer never approved doesn't run it", () => {
    const { c } = setup();
    const a = { run: vi.fn(), kept: vi.fn() };
    const b = { run: vi.fn(), kept: vi.fn() };
    c.request("review", a);
    c.request("review", b);
    expect(a.kept).toHaveBeenCalledTimes(1);
    c.closed();
    expect(b.run).not.toHaveBeenCalled();
    expect(b.kept).toHaveBeenCalledTimes(1);
  });

  it("a crash during a review keeps the switch, destroys the window and posts the bubble", () => {
    const { c, deps } = setup();
    const after = { run: vi.fn(), kept: vi.fn() };
    c.request("review", after);
    c.renderGone("crashed");
    expect(after.kept).toHaveBeenCalledTimes(1);
    expect(deps.destroy).toHaveBeenCalledTimes(1);
    expect(deps.crashed).toHaveBeenCalledTimes(1);
    c.closed();
    expect(after.run).not.toHaveBeenCalled();
  });

  it("a clean exit or a quit's renderer teardown isn't a crash; hide/show are ignored once quitting", () => {
    const { c, deps, quit } = setup();
    c.renderGone("clean-exit");
    c.onNativeClose();
    quit();
    c.hideChat(WIN, 1);
    c.renderGone("killed");
    expect(deps.hide).not.toHaveBeenCalled();
    expect(deps.destroy).not.toHaveBeenCalled();
    expect(c.onNativeClose()).toBe(false);
  });

  it("a claimed close is committed: a re-summon or a newer request can't call it off", () => {
    const { c, deps, sent } = setup();
    c.onNativeClose();
    expect(c.claim(99, 1)).toBe(false); // another renderer
    expect(c.claim(WIN, 1)).toBe(true);
    c.summon();
    const after = { run: vi.fn(), kept: vi.fn() };
    c.request("review", after); // waits on the committed close, no new request
    expect(sent).toHaveLength(1);
    c.allowClose(WIN, 1);
    expect(deps.close).toHaveBeenCalledTimes(1);
    c.closed();
    expect(after.run).toHaveBeenCalledTimes(1);
  });

  it("a weaker request after a claimed quit is refused too; the quit's wait still runs", () => {
    const { c } = setup();
    const quit = { run: vi.fn() };
    const review = { run: vi.fn(), kept: vi.fn() };
    c.request("quit", quit);
    c.claim(WIN, 1);
    c.request("review", review);
    expect(review.kept).toHaveBeenCalledTimes(1);
    c.allowClose(WIN, 1);
    c.closed();
    expect(quit.run).toHaveBeenCalledTimes(1);
    expect(review.run).not.toHaveBeenCalled();
  });

  it("an unclaimed tuck a re-summon called off can't be claimed (no close-time memory goes out)", () => {
    const { c } = setup();
    c.onNativeClose();
    c.summon();
    expect(c.claim(WIN, 1)).toBe(false);
  });

  it("a weaker request than the one in flight is refused with its own wait called off", () => {
    const { c, sent } = setup();
    const quit = { run: vi.fn() };
    const review = { run: vi.fn(), kept: vi.fn() };
    c.request("quit", quit);
    c.request("review", review);
    expect(review.kept).toHaveBeenCalledTimes(1);
    expect(sent.map((r) => r.mode)).toEqual(["quit"]);
    c.allowClose(WIN, 1);
    c.closed();
    expect(quit.run).toHaveBeenCalledTimes(1);
    expect(review.run).not.toHaveBeenCalled();
  });

  it("a reload during a review calls the switch off; a later ordinary close doesn't carry it out", () => {
    const { c, last } = setup();
    const after = { run: vi.fn(), kept: vi.fn() };
    c.request("review", after);
    c.navigated();
    expect(after.kept).toHaveBeenCalledTimes(1);
    c.onNativeClose();
    c.allowClose(WIN, last().requestId);
    c.closed();
    expect(after.run).not.toHaveBeenCalled();
  });

  it("a reload drops the outstanding request, so the next close asks again", () => {
    const { c, sent } = setup();
    c.onNativeClose();
    c.navigated();
    c.onNativeClose();
    expect(sent.map((r) => r.requestId)).toEqual([1, 2]);
  });
});

// #1950: leaving a busy local core is always reviewed, chat window or not.
describe("core switch", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const agent = { kind: "live", name: "Claude Code · bean", ids: ["live:1"] };
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const world = (busy: BusyItem[] | undefined = []) => {
    const w = {
      busy, selected: "local" as string | null, saves: [] as Array<string | null>, failSave: false, quitting: false,
      win: undefined as (ReturnType<typeof setup> & { gone: () => void }) | undefined,
      relaunch: vi.fn(), failed: vi.fn(), front: vi.fn(), opened: 0,
      /** A chat window, its page mounted unless `loading`. */
      open(loading = false) {
        const chat = setup();
        const gone = (): void => { if (w.win?.c === chat.c) w.win = undefined; chat.c.closed(); };
        chat.deps.destroy.mockImplementation(gone);
        chat.deps.close.mockImplementation(() => { if (!chat.c.onNativeClose()) gone(); });
        w.win = { ...chat, gone };
        if (!loading) { chat.c.navigated(); sw.claim(WIN); }
        return w.win;
      },
      /** The renderer's Stop & switch: asks, stops, claims, closes. */
      async stop(chat: ReturnType<typeof setup>) {
        const { requestId } = chat.last();
        if (!(await sw.approve(WIN, requestId))) return false;
        if (!(await sw.approve(WIN, requestId)) || !chat.c.claim(WIN, requestId)) return false;
        chat.c.allowClose(WIN, requestId);
        await flush();
        return true;
      },
    };
    const sw = createCoreSwitch<number>({
      busy: () => w.busy, label: () => "studio", selected: () => w.selected,
      select: async (id) => { if (w.failSave) throw new Error("disk full"); w.saves.push(id); w.selected = id; },
      chat: () => w.win?.c,
      openForReview: () => {
        w.opened++;
        const chat = w.open(true);
        return { close: () => { if (w.win?.c === chat.c) chat.deps.close(); }, destroy: () => { if (w.win?.c === chat.c) chat.deps.destroy(); } };
      },
      fence: vi.fn(), front: w.front, restart: w.relaunch, failed: w.failed, quitting: () => w.quitting,
    });
    return { w, sw };
  };
  /** The auto-opened window loads (its first navigation must not cancel the review) and claims it. */
  const mountOpened = ({ w, sw }: ReturnType<typeof world>) => {
    const chat = w.win!;
    chat.c.navigated();
    expect(chat.sent).toEqual([]);
    sw.claim(99); // another window's page
    expect(chat.sent).toEqual([]);
    sw.claim(WIN);
    return chat;
  };

  it("nothing running and no window: saves and restarts, no card", async () => {
    const { w, sw } = world();
    expect(await sw.to("r")).toBe("restarting");
    expect([w.opened, w.saves]).toEqual([0, ["r"]]);
    expect(w.relaunch).toHaveBeenCalledTimes(1);
  });

  it("busy with no window: the review waits for the opened window's page, and Stop & switch saves before it closes", async () => {
    const x = world([agent]);
    const out = x.sw.to("r");
    const chat = mountOpened(x);
    expect(chat.sent).toEqual([{ mode: "review", requestId: 1, host: { items: [agent], to: "studio" } }]);
    chat.c.showChatForReview(WIN, 1);
    expect(x.w.saves).toEqual([]);
    chat.deps.close.mockImplementationOnce(() => { expect(x.w.saves).toEqual(["r"]); chat.gone(); });
    expect(await x.w.stop(chat)).toBe(true);
    expect(await out).toBe("restarting");
    expect(x.w.relaunch).toHaveBeenCalledTimes(1);
  });

  it("Keep working closes the window the review opened, unless the user brought it up; an already-open one stays", async () => {
    for (const [opened, summoned] of [[true, false], [true, true], [false, false]]) {
      const x = world([agent]);
      if (!opened) x.w.open();
      const out = x.sw.to("r");
      const chat = opened ? mountOpened(x) : x.w.win!;
      chat.c.showChatForReview(WIN, chat.last().requestId);
      if (summoned) x.sw.summoned();
      chat.c.kept(WIN, chat.last().requestId);
      expect(await out).toBe("kept");
      expect(chat.last().mode).toBe(opened && !summoned ? "tuck" : "review"); // an ordinary close: saved, or hidden over a draft
      expect([x.w.saves, x.w.relaunch.mock.calls]).toEqual([[], []]);
    }
  });

  it("no claim in time, a crash, a close or a quit before the claim: kept, the window destroyed", async () => {
    for (const end of ["timeout", "crash", "close", "quit"] as const) {
      const x = world([agent]);
      const out = x.sw.to("r");
      const chat = x.w.win!;
      if (end === "timeout") vi.advanceTimersByTime(REVIEW_CLAIM_MS);
      else if (end === "crash") chat.c.renderGone("crashed");
      else if (end === "close") chat.gone();
      else { x.w.quitting = true; x.sw.claim(WIN); }
      expect(await out, end).toBe("kept");
      expect(x.w.win, end).toBeUndefined();
      expect([x.w.saves, x.w.relaunch.mock.calls], end).toEqual([[], []]);
    }
  });

  it("an open window still loading isn't asked before it listens, and its first navigation calls nothing off", async () => {
    const x = world();
    x.w.open(true);
    const out = x.sw.to("r");
    const chat = mountOpened(x);
    expect(x.w.opened).toBe(0);
    expect(chat.last().host).toEqual({ items: [], to: "studio" });
    await x.w.stop(chat);
    expect(await out).toBe("restarting");
  });

  it("a switch during a committed tuck never rides on it: it looks again once that window is gone", async () => {
    const x = world([agent]);
    const old = x.w.open();
    old.c.onNativeClose();
    old.c.claim(WIN, 1);
    const out = x.sw.to("r");
    old.c.allowClose(WIN, 1);
    await flush();
    expect(x.w.relaunch).not.toHaveBeenCalled();
    expect(old.sent).toHaveLength(1);
    const chat = mountOpened(x); // a window of its own
    chat.c.kept(WIN, chat.last().requestId);
    expect(await out).toBe("kept");
  });

  it("a second switch while one waits shares its outcome and brings the card forward", async () => {
    const x = world([agent]);
    const a = x.sw.to("r");
    const b = x.sw.to("other");
    expect(x.w.front).not.toHaveBeenCalled();
    const chat = mountOpened(x);
    chat.c.showChatForReview(WIN, 1);
    expect(x.sw.to("r")).toBe(a);
    expect(x.w.front).toHaveBeenCalledTimes(1);
    expect(x.w.opened).toBe(1);
    chat.c.kept(WIN, 1);
    expect([await a, await b]).toEqual(["kept", "kept"]);
  });

  it("work that arrived while deciding is reviewed again before anything is saved; work that ended isn't", async () => {
    const plans = (...ids: string[]) => ({ kind: "plan", name: `${ids.length} chat plan(s) running`, ids });
    const x = world([agent, plans("p", "q")]);
    const out = x.sw.to("r");
    const chat = mountOpened(x);
    x.w.busy = [agent, plans("q"), { kind: "routine", name: "nightly", ids: ["n@1"] }];
    expect(await x.w.stop(chat)).toBe(false);
    expect(chat.last()).toEqual({ mode: "review", requestId: 2, host: { items: x.w.busy, to: "studio" } });
    expect(x.w.saves).toEqual([]);
    // The next run of the same sprout, or another plan in the same number, isn't what the user agreed to stop.
    x.w.busy = [plans("q"), { kind: "routine", name: "nightly", ids: ["n@2"] }];
    expect(await x.w.stop(chat)).toBe(false);
    x.w.busy = [plans("z"), { kind: "routine", name: "nightly", ids: ["n@2"] }];
    expect(await x.w.stop(chat)).toBe(false);
    x.w.busy = [plans("z")];
    expect(await x.w.stop(chat)).toBe(true);
    expect(await out).toBe("restarting");
  });

  it("a failed save stops nothing: failed, said once, and the next switch asks afresh", async () => {
    const x = world([agent]);
    const chat = x.w.open();
    const out = x.sw.to("r");
    x.w.failSave = true;
    expect(await x.w.stop(chat)).toBe(false);
    expect(await out).toBe("failed");
    expect(x.w.failed).toHaveBeenCalledTimes(1);
    expect(chat.deps.close).not.toHaveBeenCalled();
    expect(x.w.selected).toBe("local");
    void x.sw.to("r");
    expect(chat.sent).toHaveLength(2);
  });

  it("called off after the save (a reload, a crash, a quit): the old selection is put back", async () => {
    for (const off of ["reload", "crash", "quit"] as const) {
      const x = world([agent]);
      const chat = x.w.open();
      const out = x.sw.to("r");
      expect(await x.sw.approve(WIN, chat.last().requestId)).toBe(true);
      if (off === "reload") chat.c.navigated();
      else if (off === "crash") chat.c.renderGone("crashed");
      else chat.c.request("quit", { run: vi.fn() });
      expect(await out, off).toBe("kept");
      await flush();
      expect(x.w.saves, off).toEqual(["r", "local"]);
      expect(x.w.relaunch, off).not.toHaveBeenCalled();
    }
  });

  it("a remote core's switch carries no host work, and other closes aren't a switch's to refuse", async () => {
    const x = world();
    x.w.busy = undefined;
    const chat = x.w.open();
    expect(await x.sw.approve(WIN, 1)).toBe(true);
    void x.sw.to("local");
    expect(chat.last()).toEqual({ mode: "review", requestId: 1 });
  });
});
