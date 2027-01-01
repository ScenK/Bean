// The other device of a race: a paired key of its own, over the same sshd and past the faults (its forced command is bean-core's own).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CONTRACT_RANGE, SHELL_FEATURES } from "../../packages/host/dist/contract.js";
import { encodeFrame, frameReader } from "../../packages/host/dist/remote.js";

export async function connectRival({ port, key }) {
  const ssh = spawn("/usr/bin/ssh", [
    "-F", "/dev/null", "-i", key, "-p", String(port), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "127.0.0.1", "bean-core attach",
  ], { stdio: ["pipe", "pipe", "inherit"] });
  const calls = new Map();
  const chats = new Map();
  let over = false;
  let ids = 0;
  let attached;
  const ready = new Promise((resolve, reject) => { attached = { resolve, reject }; });
  const end = () => {
    if (over) return;
    over = true;
    clearInterval(beat);
    ssh.kill();
    const gone = new Error("the other device isn't connected");
    attached.reject(gone);
    for (const { reject } of calls.values()) reject(gone);
    calls.clear();
  };
  const send = (frame) => ssh.stdin.write(encodeFrame(frame));
  const beat = setInterval(() => send({ type: "heartbeat", acks: {} }), 10_000);
  ssh.on("error", end);
  ssh.on("close", end);
  ssh.stdin.on("error", end);
  ssh.stdout.on("data", frameReader((frame) => {
    if (frame.type === "attached") return attached.resolve();
    if (frame.type === "error") return attached.reject(new Error(frame.message));
    if (frame.type !== "result") return;
    const call = calls.get(frame.id);
    calls.delete(frame.id);
    if (frame.ok) call?.resolve(frame.value); else call?.reject(new Error(frame.error));
  }, end));
  const call = (op, ...args) => new Promise((resolve, reject) => {
    if (over) return reject(new Error("the other device isn't connected"));
    calls.set(++ids, { resolve, reject });
    send({ type: "call", id: ids, op, args });
  });

  send({ type: "attach", shellId: randomUUID(), contract: CONTRACT_RANGE.max, minContract: CONTRACT_RANGE.min, maxContract: CONTRACT_RANGE.max, features: SHELL_FEATURES });
  await ready;

  /** Follows `chatId`; its cursor as of now. */
  const open = async (chatId, mine) => {
    let mountId = mine ?? chats.get(chatId)?.mountId;
    if (!mountId) await call("chatAttach", (mountId = randomUUID()));
    const { incarnation, rev } = await call("roomSubscribe", chatId, { mountId, tailLimit: 1 });
    const chat = { chatId, mountId, incarnation, rev };
    chats.set(chatId, chat);
    return chat;
  };
  /** The newest card of `chatId` that waits for an answer, for a test that only sees the screen. */
  const waiting = async (chatId) => {
    const { mountId } = await open(chatId);
    const { items } = await call("roomSubscribe", chatId, { mountId, tailLimit: 10 });
    const card = items.findLast((it) => it.state === "pending");
    if (!card) throw new Error("no card waits there");
    return card.id;
  };
  return {
    waiting,
    get over() { return over; },
    close: end,
    open,
    /** Confirms a card. Once the chat is open this is one call, so it can race. */
    claim: async (chatId, cardId, edits) => {
      const { mountId, incarnation } = chats.get(chatId) ?? await open(chatId);
      return call("roomCard", { chatId, incarnation, mountId, clientMsgId: randomUUID(), cardId, do: "confirm", ...(edits ? { edits } : {}) });
    },
    /** Starts a chat with a message to Bean, and keeps it open. */
    make: async (chatId, message) => {
      const mountId = randomUUID();
      await call("chatAttach", mountId);
      const reply = await call("roomSend", { chatId, mountId, clientMsgId: randomUUID(), message, source: "typed", create: {} });
      await open(chatId, mountId);
      return reply;
    },
    /** There is no room of this id, not even one only its own device may see: that one refuses others, and a room that is gone has nothing to take off. */
    isFree: async (chatId) => {
      const mountId = randomUUID();
      await call("chatAttach", mountId);
      const reply = await call("roomDocument", { chatId, mountId, pin: null });
      await call("chatRelease", mountId);
      return reply.refused === undefined;
    },
    /** Registers a phone's push token as its own, which the core then refuses to every other key. */
    takeToken: (token) => call("pushRegister", { token, mac: randomUUID() }),
    /** Deletes a chat, whoever has it open. */
    remove: (chatId) => call("chatThreadDelete", chatId, { force: true }),
    /** Sends a message to Bean. */
    say: async (chatId, message) => {
      const { mountId } = chats.get(chatId) ?? await open(chatId);
      return call("roomSend", { chatId, mountId, clientMsgId: randomUUID(), message, source: "typed" });
    },
    /** Changes a card's fields, or without `edits` dismisses it, before the other side acts. */
    edit: async (chatId, cardId, edits) => {
      const { incarnation, rev } = await open(chatId);
      return call("roomIntent", { chatId, incarnation, rev, clientMsgId: randomUUID(), intent: edits ? { type: "cardEdit", cardId, edits } : { type: "cardDismiss", cardId } });
    },
  };
}
