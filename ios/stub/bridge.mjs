// The stub core's forced command: `bean-core attach` with the control server's faults on the way back to the device.
//   bridge.mjs <state file> --key-id <uuid> --device <kind>
// What the client asked for (SSH_ORIGINAL_COMMAND) stays in the environment: bean-core decides on it, as for a real pairing.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encodeFrame, frameReader } from "../../packages/host/dist/remote.js";
import { readState } from "./state.mjs";

const [stateFile, ...identity] = process.argv.slice(2);
const core = [fileURLToPath(new URL("../../packages/host/dist/bean-core.js", import.meta.url)), "attach", ...identity];
const { exit, shellLimit } = readState(stateFile);

const UNKNOWN = [
  { id: "stub-unknown-row", kind: "stub-hologram", fallbackText: "A row from a newer Bean." },
  { id: "stub-unknown-card", kind: "stub-hologram-card", state: "pending", fallbackText: "A card from a newer Bean." },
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

  const asked = frameReader((frame) => { if (frame?.type === "call") ops.set(frame.id, frame.op); }, () => {});
  process.stdin.on("data", (chunk) => { child.stdin.write(chunk); asked(chunk); });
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
      if (op === "roomSubscribe" && state.unknown && frame.value?.mode === "snapshot") {
        frame.value.items.push(...UNKNOWN);
        frame.value.totalCount += UNKNOWN.length;
      }
    }
    await new Promise((resolve) => process.stdout.write(encodeFrame(frame), resolve));
  };
  child.stdout.on("data", answered);
  child.on("close", (code) => sent.then(() => process.exit(code ?? 1)));
}
