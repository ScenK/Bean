// The stub core's long-lived half: the model, the sshd, and the control server tests steer it with. `ios/dev-core.sh --stub` starts it.
//   control.mjs <dev dir> <ssh port> <control port> <model port>, with the run's token in BEAN_STUB_TOKEN
// Control is JSON lines over loopback TCP: {"token": …, "do": …} → {"ok": true, …} or {"ok": false, "error": …}. The list of what it
// does is closed, and no command of it lets a key in.
import { execFile, spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { startModel } from "./model.mjs";
import { connectRival } from "./rival.mjs";
import { CALM, readState, withFaults, writeState } from "./state.mjs";

const run = promisify(execFile);
const [dev, ...ports] = process.argv.slice(2);
const [sshPort, controlPort, modelPort] = ports.map(Number);
const token = Buffer.from(process.env.BEAN_STUB_TOKEN ?? "");
if (token.length < 32) throw new Error("BEAN_STUB_TOKEN is missing");
const stateFile = join(dev, "state.json");
const hostKey = join(dev, "host_key");
const LINE_MAX = 256 * 1024;

let sshd;
const answers = () => new Promise((resolve) => {
  const s = connect(sshPort, "127.0.0.1", () => { s.destroy(); resolve(true); });
  s.on("error", () => resolve(false));
});
const startSshd = async () => {
  if (sshd) return;
  const child = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", join(dev, "sshd_config")], { stdio: "inherit" });
  sshd = child;
  child.on("close", () => { if (sshd === child) sshd = undefined; });
  for (let i = 0; i < 100 && sshd; i++) {
    if (await answers()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("sshd didn't start");
};
const childrenOf = async (pids) => (pids ? (await run("/usr/bin/pgrep", ["-P", pids]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean).join(",") : "");
/** Breaks every connection there is, as a Mac that went away does. Each has two processes of sshd's, and either keeps it open. */
const cut = async () => {
  if (!sshd) return;
  const outer = await childrenOf(String(sshd.pid));
  for (const pid of [await childrenOf(outer), outer].join(",").split(",").filter(Boolean)) {
    try { process.kill(Number(pid), "SIGKILL"); } catch { /* it ended first */ }
  }
};
const stopSshd = async () => {
  if (!sshd) return;
  const child = sshd;
  const closed = new Promise((resolve) => child.once("close", resolve));
  await cut();
  child.kill();
  await closed;
};
const fingerprint = async () => (await run("/usr/bin/ssh-keygen", ["-lf", `${hostKey}.pub`])).stdout.split(" ")[1];

let rival;
const other = () => {
  const mine = rival ??= connectRival({ port: sshPort, key: join(dev, "race-key.pem") });
  return mine.then((r) => {
    if (!r.over) return r;
    if (rival === mine) rival = undefined;
    return other();
  }, (err) => { if (rival === mine) rival = undefined; throw err; });
};
const text = (v, what) => { if (typeof v !== "string" || !v) throw new Error(`${what} is missing`); return v; };

/** The card that is named, or else the newest that waits. */
const cardOf = async (r, chatId, cardId) => cardId ?? r.waiting(chatId);

const COMMANDS = {
  status: async () => ({ state: readState(stateFile), reachable: sshd !== undefined, fingerprint: await fingerprint() }),
  /** Any of `CALM`'s, and they stay until `reset`. `exit` and `shellLimit` are for the next connections. */
  set: async ({ faults }) => { writeState(stateFile, withFaults(readState(stateFile), faults ?? {})); },
  reset: async () => {
    writeState(stateFile, CALM);
    await startSshd();
    if (rival) await rival.then((r) => r.close(), () => {});
    rival = undefined;
  },
  cut,
  unreachable: async ({ on }) => (on === false ? startSshd() : stopSshd()),
  rotateHostKey: async () => {
    const up = sshd !== undefined;
    await stopSshd();
    rmSync(hostKey);
    await run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", hostKey]);
    if (up) await startSshd();
    return { fingerprint: await fingerprint() };
  },
  /** The other device opens the chat, so its `claim` is quick. */
  open: async ({ chatId }) => { await (await other()).open(text(chatId, "chatId")); },
  claim: async ({ chatId, cardId, edits }) => {
    const r = await other();
    return { reply: await r.claim(text(chatId, "chatId"), await cardOf(r, chatId, cardId), edits) };
  },
  edit: async ({ chatId, cardId, edits }) => {
    const r = await other();
    return { reply: await r.edit(text(chatId, "chatId"), await cardOf(r, chatId, cardId), edits) };
  },
  make: async ({ chatId, message }) => ({ reply: await (await other()).make(text(chatId, "chatId"), text(message, "message")) }),
  remove: async ({ chatId }) => ({ reply: await (await other()).remove(text(chatId, "chatId")) }),
  say: async ({ chatId, message }) => ({ reply: await (await other()).say(text(chatId, "chatId"), text(message, "message")) }),
  /** The phone's push token (hex) belongs to the other device's key, as after a pairing anew. */
  takeToken: async ({ push }) => { await (await other()).takeToken(text(push, "push")); },
  /** Whether the core let go of the last chat a device started off the record. */
  isFree: async () => ({ free: await (await other()).isFree(readFileSync(join(dev, "private-chat"), "utf8")) }),
  /** A push to a simulator, which the simulator itself can't ask for. */
  push: async ({ device = "booted", bundle = "dev.scenk.bean.ios", payload }) => {
    if (!/^(booted|[0-9A-Fa-f-]{36})$/.test(device) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundle)) throw new Error("no such simulator or app");
    const push = run("/usr/bin/xcrun", ["simctl", "push", device, bundle, "-"], { timeout: 30_000 });
    push.child.stdin.on("error", () => {});
    push.child.stdin.end(JSON.stringify(payload));
    await push;
  },
};

// One at a time where sshd or the state changes; the other device's may race.
const RACES = new Set(["open", "claim", "edit", "make", "remove", "say", "takeToken", "isFree", "push"]);
let turn = Promise.resolve();
const handle = async (line) => {
  let ask;
  try { ask = JSON.parse(line); } catch { /* refused below */ }
  const given = Buffer.from(typeof ask?.token === "string" ? ask.token : "");
  if (given.length !== token.length || !timingSafeEqual(given, token)) return undefined;
  if (typeof ask.do !== "string" || !Object.hasOwn(COMMANDS, ask.do)) return { ok: false, error: `no such command: ${ask.do}` };
  try {
    const does = () => COMMANDS[ask.do](ask);
    if (RACES.has(ask.do)) return { ok: true, ...await does() };
    const mine = turn.then(does);
    turn = mine.catch(() => {});
    return { ok: true, ...await mine };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
};
const control = createServer((sock) => {
  let waiting = "";
  sock.setEncoding("utf8");
  sock.on("error", () => {});
  sock.on("data", async (chunk) => {
    waiting += chunk;
    if (waiting.length > LINE_MAX) return sock.destroy();
    const lines = waiting.split("\n");
    waiting = lines.pop();
    for (const line of lines) {
      const answer = await handle(line);
      if (!answer) return sock.end(`${JSON.stringify({ ok: false, error: "wrong token" })}\n`);
      sock.write(`${JSON.stringify(answer)}\n`);
    }
  });
});

const stop = async () => {
  await rival?.then((r) => r.close(), () => {});
  await stopSshd();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

writeState(stateFile, CALM);
try {
  await startModel(modelPort);
  await startSshd();
  await new Promise((resolve, reject) => {
    control.once("error", reject);
    control.listen(controlPort, "127.0.0.1", resolve);
  });
} catch (err) {
  console.error(`stub: ${err.message}`);
  await stopSshd();
  process.exit(1);
}
