import { describe, expect, it, vi } from "vitest";
import { createChatClose } from "../src/chat-close.js";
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
