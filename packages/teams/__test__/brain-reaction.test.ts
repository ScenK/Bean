import { afterEach, expect, test, vi } from "vitest";
import { BRAIN_REACTION, brainReactor, type ReactionsFor, type RefActivity } from "../src/teams-transport.js";

const POST = "19:abc@thread.tacv2;messageid=1700";

function activity(over: Partial<RefActivity> = {}): RefActivity {
  return {
    id: "1712", serviceUrl: "https://smba.trafficmanager.net/amer/",
    from: { id: "29:alice" }, recipient: { id: "28:bean" },
    conversation: { id: POST, conversationType: "channel" }, ...over,
  };
}

function recorder(add: () => Promise<unknown> = async () => {}) {
  const calls: { serviceUrl: string; args: unknown[] }[] = [];
  const reactionsFor: ReactionsFor = (serviceUrl) => ({
    add: async (...args) => { calls.push({ serviceUrl, args }); return add(); },
  });
  return { calls, reactionsFor };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test("reacts 🧠 on the captured message at the ingress service URL", async () => {
  const { calls, reactionsFor } = recorder();
  const a = activity();
  const react = brainReactor(a, reactionsFor);
  // Ambient capture fires long after the turn; a later mutation of the activity must not leak in.
  a.serviceUrl = "https://elsewhere"; a.id = "9999"; a.conversation.id = "other";
  await react!();
  expect(calls).toEqual([{ serviceUrl: "https://smba.trafficmanager.net/amer/", args: [POST, "1712", BRAIN_REACTION] }]);
  expect(BRAIN_REACTION).toBe("1f9e0_brain");
});

test("no reactor without an activity id, a service URL, or on a targeted message", () => {
  const { reactionsFor } = recorder();
  expect(brainReactor(activity({ id: undefined }), reactionsFor)).toBeUndefined();
  expect(brainReactor(activity({ serviceUrl: undefined }), reactionsFor)).toBeUndefined();
  expect(brainReactor(activity({ recipient: { id: "28:bean", isTargeted: true } }), reactionsFor)).toBeUndefined();
});

test("a rejected reaction (403/404) fails open with one try and a warning", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { calls, reactionsFor } = recorder(async () => { throw new Error("403 Forbidden"); });
  await expect(brainReactor(activity(), reactionsFor)!()).resolves.toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith("teams 1f9e0_brain reaction failed:", "403 Forbidden");
});

test("a hung reaction is abandoned after the timeout", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { calls, reactionsFor } = recorder(() => new Promise(() => {}));
  const done = brainReactor(activity(), reactionsFor, 5000)!();
  await vi.advanceTimersByTimeAsync(5000);
  await expect(done).resolves.toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith("teams 1f9e0_brain reaction failed:", "timed out after 5000 ms");
});
