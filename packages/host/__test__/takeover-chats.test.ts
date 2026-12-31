import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS } from "../src/attachments.js";
import { createHost } from "../src/host.js";

// A chat another remote shell (or this one, before it crashed) still has open, on the real host (#1938).
const A = "b0000000-0000-4000-8000-000000000001";
const [M1, M2, M3] = ["a0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000003"];
const [ONE, TWO] = ["d0000000-0000-4000-8000-000000000001", "d0000000-0000-4000-8000-000000000002"];
const LOCAL = 1;

let host: Awaited<ReturnType<typeof createHost>>;
let quit: (() => void)[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "bean-takeover-"));
  quit = [];
  host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), chatRooms: { push: vi.fn(), listChanged: vi.fn(), roomDeleted: vi.fn() },
    notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === LOCAL, onQuit: (fn) => quit.push(fn),
    bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
});
afterEach(() => {
  for (const fn of quit) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const attach = (shellId: string) => {
  const at = host.attachments.attach(shellId, () => {});
  if (!at.ok) throw new Error("busy");
  return { client: at.clientId, generation: at.generation };
};
/** No API key here: a turn ends in its error row. */
const say = async (client: number, mountId: string, message: string, incognito?: true): Promise<void> => {
  const known = host.chatRooms!.open(A) !== undefined;
  const r = host.handlers.rooms!.send(client, { chatId: A, mountId, clientMsgId: crypto.randomUUID(), message, source: "typed", ...(known ? {} : { create: incognito ? { incognito } : {} }) });
  if ("refused" in r) throw new Error(r.refused);
  while (host.chatRooms!.peek(A)?.state.items.some((it) => it.kind === "working")) await new Promise((done) => setImmediate(done));
  await new Promise((done) => setImmediate(done));
};
const open = (client: number, mountId: string): void => {
  host.handlers.chat.attach(client, mountId);
  host.handlers.rooms!.subscribe(client, A, { mountId });
};
const said = () => host.chatRooms!.open(A)!.state.items.flatMap((it) => (it.kind === "user" ? [it.text] : []));
const holders = () => host.handlers.threads.holdersOf(A);

test("after a takeover both computers can send in the chat, and the first one's work gets its normal grace", async () => {
  const one = attach(ONE);
  host.handlers.chat.attach(one.client, M1);
  await say(one.client, M1, "first");
  const room = host.chatRooms!.peek(A)!;
  room.apply({ type: "delegate", step: "propose", id: "d1", proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } });
  room.apply({ type: "delegate", step: "starting", id: "d1", prompt: "fix", choice: { projectPath: "/p" } });
  room.apply({ type: "delegate", step: "attachTaskId", id: "d1", taskId: "t1", instruction: "fix", buffered: [] });
  const cancelChat = vi.spyOn(host.delegateTasks, "cancelChat");
  const stopLive = vi.spyOn(host.liveTasks, "releaseMount");

  const two = attach(TWO);
  open(two.client, M2);
  await say(two.client, M2, "second");
  expect(holders()).toEqual([M1, M2]);
  expect([M1, M2].map(host.attachments.connected)).toEqual([false, true]);
  expect(host.handlers.chat.holder(M1)).toBe(one.client);
  expect(room.activity.working).toBe(true);

  expect(attach(ONE).client).toBe(one.client);
  await say(one.client, M1, "back again");
  attach(TWO);
  expect(stopLive).not.toHaveBeenCalled();

  // The first computer is gone for good: only its own mount goes.
  const beat = () => host.attachments.heartbeat(attach(TWO).generation);
  for (let t = 0; t < HEARTBEAT_TIMEOUT_MS + DISCONNECT_GRACE_MS; t += HEARTBEAT_TIMEOUT_MS / 2) { beat(); vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS / 2); }
  expect(host.handlers.chat.holder(M1)).toBeUndefined();
  expect(stopLive.mock.calls).toEqual([[M1]]);
  expect(holders()).toEqual([M2]);
  expect(cancelChat).not.toHaveBeenCalled();
  await say(two.client, M2, "still here");
  expect(said()).toEqual(["first", "second", "back again", "still here"]);
});

test("an app that was killed and started again on the same computer goes on with its chat", async () => {
  const before = attach(ONE);
  host.handlers.chat.attach(before.client, M1);
  await say(before.client, M1, "before");
  const after = attach(ONE);
  expect(after.client).toBe(before.client);
  open(after.client, M2);
  expect(host.handlers.threads.get(M2, A)).toMatchObject({ id: A }); // the other way in
  await say(after.client, M2, "after");
  expect(said()).toEqual(["before", "after"]);
});

test("an off-the-record chat stays hidden from the computer that takes over", async () => {
  const one = attach(ONE);
  host.handlers.chat.attach(one.client, M1);
  await say(one.client, M1, "psst", true);
  const two = attach(TWO);
  expect(() => open(two.client, M2)).toThrow(/isn't here any more/);
  await expect(say(two.client, M2, "me too")).rejects.toThrow(/isn't here any more/);
});

test("a chat this computer's window works in is still refused to any other", async () => {
  const one = attach(ONE);
  host.handlers.chat.attach(one.client, M1);
  await say(one.client, M1, "remote");
  host.handlers.chat.attach(LOCAL, M2);
  await say(LOCAL, M2, "local"); // past the remote one's
  host.handlers.chat.attach(LOCAL, M3);
  await expect(say(LOCAL, M3, "no")).rejects.toThrow(/already open/); // whichever holds it first
  await say(one.client, M1, "still in it");
});
