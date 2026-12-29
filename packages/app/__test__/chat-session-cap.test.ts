import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Only ever lower this: ChatSession.tsx shrinks as its transcript logic moves out (#1870).
const MAX_LINES = 3683;

it("ChatSession.tsx stays within its line cap", () => {
  const file = fileURLToPath(new URL("../src/renderer/components/chat/ChatSession.tsx", import.meta.url));
  const lines = readFileSync(file, "utf8").trimEnd().split("\n").length;
  expect(lines, `ChatSession.tsx has ${lines} lines, over its cap of ${MAX_LINES}. Put new transcript logic in @bean/core/chat-transcript instead of raising the cap.`)
    .toBeLessThanOrEqual(MAX_LINES);
});
