// A stand-in model for ios/dev-core.sh --stub: echoes the message, with enough text to scroll.
import { createServer } from "node:http";

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let said = "";
    try {
      const last = JSON.parse(body).input?.filter?.((i) => i.role === "user").at(-1)?.content;
      said = typeof last === "string" ? last : last?.map((c) => c.text ?? "").join("") ?? "";
    } catch { /* not a turn */ }
    const text = `Echo: ${said.slice(-200)}\n\n${Array.from({ length: 25 }, (_, i) => `${i + 1}. A line with **bold**, \`code\` and 中文。`).join("\n")}\n\nEnd of echo.`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text }] }] }));
  });
}).listen(Number(process.argv[2]), "127.0.0.1");
