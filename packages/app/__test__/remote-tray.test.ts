import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_PENDING_MS, CHATOPS_ERROR_DISPLAY_MS, PROPOSALS_POLL_MS, PROPOSALS_STALE_MS, createRemoteTray } from "../src/remote-tray.js";

const off = { running: false, enabled: false };
const on = { running: true, enabled: true };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setImmediate(r));

function setup(opts: { unsupported?: string[] } = {}) {
  const calls: Array<{ op: string; args: unknown[]; d: ReturnType<typeof deferred<unknown>> }> = [];
  const errors: string[] = [];
  const tray = createRemoteTray({
    call: (op, args) => { const d = deferred<unknown>(); calls.push({ op, args, d }); return d.promise; },
    supports: (op) => !opts.unsupported?.includes(op),
    onToggleError: (bot, m) => errors.push(`${bot}: ${m}`),
    timers: { setInterval, clearInterval, setTimeout, clearTimeout },
  });
  const last = (op: string) => [...calls].reverse().find((c) => c.op === op)!;
  return { tray, calls, errors, last };
}

describe("remote tray cache (#1542)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows nothing until attached and seeded, then the core's bots and proposal count", async () => {
    const { tray, last } = setup();
    expect(tray.botRows()).toBeUndefined();
    expect(tray.proposalCount()).toBe(0);
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: on, teams: off });
    last("skillProposalsList").d.resolve({ pending: [{}, {}], applied: [{}] });
    await flush();
    expect(tray.botRows()).toEqual({ discord: on, teams: off });
    expect(tray.proposalCount()).toBe(2);
  });

  it("drops a reply from an earlier connection", async () => {
    const { tray, calls } = setup();
    tray.attached();
    const [status, list] = calls;
    tray.detached();
    tray.attached();
    status!.d.resolve({ discord: on, teams: on });
    list!.d.resolve({ pending: [{}], applied: [] });
    await flush();
    expect(tray.botRows()).toBeUndefined();
    expect(tray.proposalCount()).toBe(0);
  });

  it("never lets the initial status overwrite a newer live event", async () => {
    const { tray, last } = setup();
    tray.attached();
    tray.onChatopsEvent({ bot: "discord", running: true, enabled: true });
    last("chatopsStatus").d.resolve({ discord: off, teams: off });
    await flush();
    expect(tray.botRows()).toEqual({ discord: on, teams: off });
  });

  it("detach clears both caches and stops the poll", async () => {
    const { tray, calls, last } = setup();
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: on, teams: off });
    last("skillProposalsList").d.resolve({ pending: [{}], applied: [] });
    await flush();
    tray.detached();
    expect(tray.botRows()).toBeUndefined();
    expect(tray.proposalCount()).toBe(0);
    const before = calls.length;
    vi.advanceTimersByTime(PROPOSALS_POLL_MS * 3);
    expect(calls.length).toBe(before);
    tray.onChatopsEvent({ bot: "teams", running: true, enabled: true }); // detached: ignored
    expect(tray.botRows()).toBeUndefined();
  });

  it("polls proposals every minute and hides a count older than two minutes", async () => {
    const { tray, calls, last } = setup();
    tray.attached();
    last("skillProposalsList").d.resolve({ pending: [{}, {}, {}], applied: [] });
    await flush();
    vi.advanceTimersByTime(PROPOSALS_POLL_MS);
    expect(calls.filter((c) => c.op === "skillProposalsList")).toHaveLength(2);
    expect(tray.proposalCount()).toBe(3); // the poll is still out: the last count holds
    vi.advanceTimersByTime(PROPOSALS_STALE_MS);
    expect(tray.proposalCount()).toBe(0);
  });

  it("a newer read wins over an older one in the same connection", async () => {
    const { tray, calls } = setup();
    tray.attached();
    tray.refresh();
    const lists = calls.filter((c) => c.op === "skillProposalsList");
    lists[1]!.d.resolve({ pending: [{}], applied: [] });
    await flush();
    lists[0]!.d.resolve({ pending: [{}, {}, {}, {}], applied: [] });
    await flush();
    expect(tray.proposalCount()).toBe(1);
  });

  it("skips ops the core doesn't run", () => {
    const { tray, calls } = setup({ unsupported: ["chatopsStatus", "skillProposalsList", "chatopsStart"] });
    tray.attached();
    expect(calls).toHaveLength(0);
    expect(tray.botRows()).toBeUndefined();
    expect(tray.canToggle(true)).toBe(false);
    expect(tray.canToggle(false)).toBe(true);
  });

  it("Start shows Starting… until the core's event, then the event's state", async () => {
    const { tray, last } = setup();
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: off, teams: off });
    await flush();
    tray.toggle("discord", true);
    expect(last("chatopsStart").args).toEqual(["discord"]);
    expect(tray.botRows()!.discord.pending).toBe("Starting…");
    tray.toggle("discord", true); // pending: no second call
    expect(tray.botRows()!.discord.pending).toBe("Starting…");
    tray.onChatopsEvent({ bot: "discord", running: true, enabled: true });
    expect(tray.botRows()!.discord).toEqual(on);
  });

  it("a lost event never wedges the row: pending clears after a bounded wait", async () => {
    const { tray, last } = setup();
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: on, teams: off });
    await flush();
    tray.toggle("discord", false);
    last("chatopsStop").d.resolve(undefined);
    await flush();
    expect(tray.botRows()!.discord.pending).toBe("Stopping…");
    vi.advanceTimersByTime(BOT_PENDING_MS + 1);
    expect(tray.botRows()!.discord.pending).toBeUndefined();
  });

  it("a failed Start clears pending, shows its error briefly and reports it", async () => {
    const { tray, last, errors } = setup();
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: off, teams: off });
    await flush();
    tray.toggle("teams", true);
    last("chatopsStart").d.reject(new Error("Updating"));
    await flush();
    expect(errors).toEqual(["teams: Updating"]);
    expect(tray.botRows()!.teams).toEqual({ ...off, error: "Updating" });
    vi.advanceTimersByTime(CHATOPS_ERROR_DISPLAY_MS + 1);
    expect(tray.botRows()!.teams).toEqual(off);
  });

  it("a Start the core accepted but whose bot failed to launch is reported once", async () => {
    const { tray, last, errors } = setup();
    tray.attached();
    last("chatopsStatus").d.resolve({ discord: off, teams: off });
    await flush();
    tray.toggle("discord", true);
    last("chatopsStart").d.resolve(undefined);
    await flush();
    tray.onChatopsEvent({ bot: "discord", running: false, enabled: true, error: "No discord.json" });
    tray.onChatopsEvent({ bot: "discord", running: false, enabled: true, error: "No discord.json" }); // not pending: silent
    expect(errors).toEqual(["discord: No discord.json"]);
  });
});
