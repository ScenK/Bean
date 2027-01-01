// A model for the stub core: OpenAI's /v1/responses with an answer that depends only on what was asked, so calls may come in any
// order and at once. The last `stub:<word>` of the message a person just sent picks it; without one the answer is an echo.
import { createServer } from "node:http";

const PLAN = { steps: [
  { id: "check", kind: "command", command: "true" },
  { id: "implement", kind: "delegate", cli: "claude", instruction: "Say hello." },
  { id: "publish", kind: "command", command: "true", checkpoint: "push" },
] };
const SPROUT = { name: "stub-draft", description: "Drafted by the stub model.", enabled: true, cron: "0 9 * * 1", steps: [{ kind: "chat", instruction: "Say good morning." }], sinks: {} };

/** `stub:<word>` → the tool the model calls, and with what. `project` = the first one the tool offers. */
const CARDS = {
  run: ["propose_run", () => ({ skill: "draft-reply", instruction: "Thank them for the review." })],
  note: ["propose_note", () => ({ title: "Stub note", body: "- [ ] First\n- [ ] Second" })],
  skill: ["propose_skill", () => ({ name: "stub-skill", body: "---\ntarget: chat\ndescription: Made by the stub\n---\n\n# Stub skill\n" })],
  send: ["propose_send", () => ({ destination: "general", text: "Hello from the stub." })],
  routine: ["propose_routine", () => ({ json: JSON.stringify(SPROUT) })],
  signal: ["propose_signal", () => ({ action: "set", key: "stub.ready", value: "yes", ttlMinutes: 60 })],
  group: ["propose_group_pause", () => ({ action: "pause", group: "stub" })],
  delegate: ["propose_delegate", (project) => ({ project, instruction: "Say hello." })],
  "delegate-hang": ["propose_delegate", (project) => ({ project, instruction: "agent:hang" })],
  "delegate-fail": ["propose_delegate", (project) => ({ project, instruction: "agent:fail" })],
  sprout: ["propose_sprout_run", () => ({ routine: "check-readme" })],
  todo: ["propose_todo", () => ({ routine: "queue-worker", text: "Look at the README." })],
  offer: ["propose_live_session", (project) => ({ project, instruction: "Say hello." })],
  plan: ["propose_plan", (project) => ({ project, ...PLAN })],
};

const textOf = (content) => (Array.isArray(content) ? content.map((p) => p.text ?? "").join("\n") : String(content ?? ""));
const said = (text, more = {}) => ({ body: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }], ...more } });

/** The answer to one request: `body`, or `status` to fail with, or `hang`; after `delayMs`. `retry` = the SDK's count for this call. */
export function answer(request, retry = 0) {
  const last = request.input?.at(-1);
  if (last?.type === "function_call_output") return said(`Stub reply to the tool: ${last.output}`);
  // Only a chat's own turn has words of a person's: what Bean asks by itself (a summary, a digest) may quote an old one.
  const typed = request.prompt_cache_key === "bean-converse-desktop";
  const text = textOf(last?.content);
  const word = typed ? [...text.matchAll(/stub:([a-z-]+)/g)].at(-1)?.[1] : undefined;
  const card = Object.hasOwn(CARDS, word ?? "") ? CARDS[word] : undefined;
  if (card) {
    const [name, args] = card;
    const tool = request.tools?.find((t) => t.name === name);
    if (!tool) return said(`Stub: ${name} isn't offered in this chat.`);
    const call = { type: "function_call", call_id: `call_${name}`, name, arguments: JSON.stringify(args(tool.parameters?.properties?.project?.enum?.[0])) };
    return { body: { status: "completed", output: [...said(`Here is a ${word} card.`).body.output, call] } };
  }
  switch (word) {
    case "error": return { status: 400 }; // the SDK doesn't try a 400 again
    case "flaky": return retry > 0 ? said("Stub reply after a retry.") : { status: 500 };
    case "slow": return { ...said("Stub reply, slowly."), delayMs: 3_000 };
    case "hang": return { hang: true };
    case "cut": return said("Stub reply that was cut", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    case "long": return said(Array.from({ length: 200 }, (_, i) => `Line ${i + 1} of a long stub reply.`).join("\n\n"));
    default: return said(typed ? `Stub reply: ${text.slice(0, 200)}` : "Stub reply.");
  }
}

export function startModel(port) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const failed = (status) => send(status, { error: { message: "stub failure", type: "stub" } });
      if (req.method !== "POST" || req.url !== "/v1/responses") return failed(404);
      let a;
      try { a = answer(JSON.parse(Buffer.concat(chunks).toString("utf8")), Number(req.headers["x-stainless-retry-count"] ?? 0)); } catch { return failed(400); }
      if (a.hang) return; // until the client gives up
      if (a.status) return failed(a.status);
      setTimeout(() => send(200, a.body), a.delayMs ?? 0);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
