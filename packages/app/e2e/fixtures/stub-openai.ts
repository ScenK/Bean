import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubReply {
  content?: string;
  toolCall?: { name: string; args: Record<string, unknown> };
  /** Never answer: the request is held until the client gives up (a Stop aborts it). */
  hang?: boolean;
  /** Answer only after this many ms (a slow model, still answering after the client moved on). */
  delayMs?: number;
  /** Fail the call with this HTTP status (a 4xx: the SDK doesn't retry it) — a clean model failure. */
  status?: number;
}

export interface StubOpenAI {
  url: string;
  /** Queues one canned response; each `/v1/responses` request consumes the next queued
   * reply, FIFO. Queue exactly as many replies as requests the test will trigger — an
   * under-queued request gets a safe empty-content fallback rather than hanging. */
  queue: (reply: StubReply) => void;
  /** Every `/v1/responses` request body seen so far, parsed (raw text if it isn't JSON). */
  requests: unknown[];
  /** How many held (`hang`) requests the client has closed. */
  aborted: () => number;
  close: () => Promise<void>;
}

/**
 * A minimal stand-in for `POST /v1/responses` — just enough of the OpenAI response shape that
 * `makeOpenAIConverseWithClient` (packages/core/src/openai-chat.ts) reads: the `output[]`
 * array, with `message` items carrying `content[].text` and `function_call` items carrying
 * `name`/`arguments`/`call_id`. Bean's brain left chat.completions because function tools and
 * reasoning effort can't be combined there — see .memory/project-openai-responses-api.md.
 */
export async function startStubOpenAI(): Promise<StubOpenAI> {
  const replies: StubReply[] = [];
  const requests: unknown[] = [];
  let aborted = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    // A held request's socket closes under it: never an uncaught error.
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      try { requests.push(JSON.parse(body)); } catch { requests.push(body); }
      const reply = replies.shift();
      if (reply?.hang) {
        res.on("close", () => { aborted++; });
        return;
      }
      if (reply?.status) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub failure", type: "invalid_request_error" } }));
        return;
      }
      const output: Record<string, unknown>[] = [
        { type: "message", content: [{ type: "output_text", text: reply?.content ?? "" }] },
      ];
      if (reply?.toolCall) {
        output.push({
          type: "function_call",
          call_id: `call_${reply.toolCall.name}`,
          name: reply.toolCall.name,
          arguments: JSON.stringify(reply.toolCall.args),
        });
      }
      const send = (): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output }));
      };
      if (reply?.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    queue: (reply) => replies.push(reply),
    requests,
    aborted: () => aborted,
    // A still-held request would keep close() waiting forever.
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
