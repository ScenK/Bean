import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Only ever lower this: ChatSession.tsx shrinks as its transcript logic moves out (#1870).
const MAX_LINES = 2269;

const source = readFileSync(fileURLToPath(new URL("../src/renderer/components/chat/ChatSession.tsx", import.meta.url)), "utf8");

it("ChatSession.tsx stays within its line cap", () => {
  const lines = source.trimEnd().split("\n").length;
  expect(lines, `ChatSession.tsx has ${lines} lines, over its cap of ${MAX_LINES}. Put new transcript logic in @bean/core/chat-transcript instead of raising the cap.`)
    .toBeLessThanOrEqual(MAX_LINES);
});

it("only the dispatcher changes the transcript", () => {
  const start = source.indexOf("  const dispatch = (action: TranscriptAction");
  const end = source.indexOf("\n  };\n", start);
  expect(start).toBeGreaterThan(0);
  // Any mention of setItems counts, so it can't be handed to a helper either; its useState line is the one exception.
  const writes = /\bsetItems\b|\bitemsRef\.current\s*=(?!=)/g;
  const outside = (source.slice(0, start) + source.slice(end)).replace("const [items, setItems] = useState", "");
  expect(outside.match(writes), "Add an action to reduceTranscript (@bean/core/chat-transcript) and dispatch it.").toBeNull();
  expect(source.slice(start, end).match(writes)).toEqual(["itemsRef.current =", "setItems"]);
});
