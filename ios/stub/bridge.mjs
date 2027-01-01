// The stub core's forced command: `bean-core attach` with the control server's faults on the way back to the device.
//   bridge.mjs <state file> --key-id <uuid> --device <kind>
// What the client asked for (SSH_ORIGINAL_COMMAND) stays in the environment: bean-core decides on it, as for a real pairing.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFrame, frameReader } from "../../packages/host/dist/remote.js";
import { readState } from "./state.mjs";

const [stateFile, ...identity] = process.argv.slice(2);
const core = [fileURLToPath(new URL("../../packages/host/dist/bean-core.js", import.meta.url)), "attach", ...identity];
const { exit, shellLimit } = readState(stateFile);

// How far each connection got and when, by the device's port as in sshd's log: `ios/ui-test.sh` prints it after a failure or a `noAnswer` (#2018).
const log = (what) => appendFileSync(join(dirname(stateFile), "bridge.log"), `${new Date().toISOString()} port ${process.env.SSH_CONNECTION?.split(" ")[1]} ${what}\n`);
const once = (what) => { let said = false; return () => { if (!said) { said = true; log(what); } }; };
log("bridge started");
process.on("exit", (code) => log(`bridge exits ${code}`));

const UNKNOWN = [
  { id: "stub-unknown-row", kind: "stub-hologram", fallbackText: "A row from a newer Bean." },
  { id: "stub-unknown-card", kind: "stub-hologram-card", state: "pending", fallbackText: "A card from a newer Bean." },
  { id: "stub-settled-card", kind: "stub-hologram-card", state: "done", fallbackText: "A settled card from a newer Bean." },
];
// Rows a saved chat doesn't keep whole, or that nothing in the stub makes.
const demo = join(process.env.HOME ?? "", "demo");
const at = new Date().toISOString();
const RICH = [
  { id: "stub-steps", kind: "reply", at, agent: "claude", text: "**Done.** ![A beacon](https://example.com/beacon.png) and [the notes](file:///demo/my%20notes.md)",
    tail: ["bash: ls -la", "read_file: README.md"], stepCount: 5, footer: "— turn done (2.0s)", agentImages: [join(demo, "picture.png"), join(demo, "gone.png"), join(demo, "large.png")] },
  { id: "stub-details", kind: "status", tone: "info", text: "Handed over 2 messages", details: ["The first detail"] },
  { id: "stub-memory", kind: "memory", state: "kept", saved: [{ id: "m1", text: "Tea, not coffee" }], fallbackText: "Remembered: Tea, not coffee" },
  { id: "stub-forgot", kind: "forgot", state: "kept", text: "The old address", fallbackText: "Forgot — The old address" },
  { id: "stub-pulse", kind: "post", postId: "stub-pulse", sprout: "pulse", postKind: "pulse", at, text: "You have a free hour." },
  { id: "stub-dm", kind: "dm", seq: 1, via: "discord", role: "user", name: "Ann", at, text: "Is it ready?" },
  { id: "stub-task", kind: "task-link", threadId: "00000000-0000-4000-8000-000000000002", title: "A short task chat" },
  { id: "stub-continued", kind: "continued", surface: "discord", conversationId: "200000000000000002", title: "Lunch on Friday" },
];

if (exit !== null) {
  process.stderr.write(`stub: exit ${exit}\n`);
  process.exit(exit);
}
if (!/ attach$/.test(process.env.SSH_ORIGINAL_COMMAND ?? "")) {
  spawn(process.execPath, core, { stdio: "inherit" }).on("close", (code) => process.exit(code ?? 1));
} else if (shellLimit) {
  process.stdout.write(encodeFrame({ type: "error", code: "shell_limit", message: "10 devices are already connected." }), () => process.exit(0));
} else pipe();

function pipe() {
  const child = spawn(process.execPath, core, { stdio: ["pipe", "pipe", "inherit"] });
  const ops = new Map();
  const broken = () => { child.kill(); process.exit(1); };
  for (const stream of [process.stdin, process.stdout, child.stdin]) stream.on("error", broken);

  const asked = frameReader((frame) => { 
    if (frame?.type !== "call") return;
    ops.set(frame.id, frame.op);
    // For the control server's `isFree`: nobody else can name a chat off the record.
    if (frame.op === "roomSend" && frame.args[0]?.create?.incognito) writeFileSync(join(dirname(stateFile), "private-chat"), frame.args[0].chatId);
  }, () => {});
  const heard = once("device's first bytes"), answers = once("core's first bytes");
  process.stdin.on("data", (chunk) => { heard(); child.stdin.write(chunk); asked(chunk); });
  process.stdin.on("end", () => child.stdin.end());

  // One after the other, so a delayed frame is never overtaken.
  let sent = Promise.resolve();
  const answered = frameReader((frame) => { sent = sent.then(() => pass(frame)); }, broken);
  const pass = async (frame) => {
    const state = readState(stateFile);
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (frame.type === "attached" && state.app) frame.handshake.app = true;
    if (frame.type === "result") {
      const op = ops.get(frame.id);
      ops.delete(frame.id);
      if (op === state.drop) return broken();
      // Below everything: the core places a new row after one of its own, so these never get in the way.
      if (op === "roomSubscribe" && frame.value?.mode === "snapshot") {
        const more = [...(state.rich ? RICH : []), ...(state.unknown ? UNKNOWN : [])];
        frame.value.items.push(...more);
        frame.value.totalCount += more.length;
      }
    }
    await new Promise((resolve) => process.stdout.write(encodeFrame(frame), resolve));
  };
  child.stdout.on("data", (chunk) => { answers(); answered(chunk); });
  child.on("close", (code) => sent.then(() => process.exit(code ?? 1)));
}
