// A stand-in model for ios/dev-core.sh --stub: echoes the message, with enough text to scroll. "propose a note"
// and "propose a run" call Bean's tool for it instead, "wait" answers late.
import { createServer } from "node:http";

const TOOLS = {
  "propose a note": { name: "propose_note", arguments: { title: "Stub note", body: "Written by the **stub**.\n\n- [ ] first\n- [ ] second" } },
  "propose a run": { name: "propose_delegate", arguments: { project: process.argv[3], instruction: "Tidy the demo project." } },
};

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let said = "";
    let turn = {};
    try {
      turn = JSON.parse(body);
      const last = turn.input?.filter?.((i) => i.role === "user").at(-1)?.content;
      said = typeof last === "string" ? last : last?.map((c) => c.text ?? "").join("") ?? "";
    } catch { /* not a turn */ }
    const text = `Echo: ${said.slice(-200)}\n\n${Array.from({ length: 25 }, (_, i) => `${i + 1}. A line with **bold**, \`code\` and 中文。`).join("\n")}\n\nEnd of echo.`;
    const words = Object.keys(TOOLS).find((w) => said.includes(w));
    const tool = turn.tools?.some((t) => t.name === TOOLS[words]?.name) && turn.input.at(-1)?.type !== "function_call_output" ? TOOLS[words] : undefined;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: [tool ? { type: "function_call", call_id: "stub", name: tool.name, arguments: JSON.stringify(tool.arguments) }
        : { type: "message", content: [{ type: "output_text", text }] }] }));
    }, said.includes("wait") ? 4000 : 0);
  });
}).listen(Number(process.argv[2]), "127.0.0.1");
