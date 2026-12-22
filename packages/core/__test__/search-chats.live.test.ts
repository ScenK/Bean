import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { afterAll, describe, expect, it } from "vitest";
import { searchChatsTool } from "../src/chat-search.js";
import { converse } from "../src/converse.js";
import { closeDb } from "../src/db.js";
import { saveDesktopChat } from "../src/desktop-chats.js";
import { makeOpenAIConverseWithClient } from "../src/openai-chat.js";
import { DEFAULT_PERSONA } from "../src/persona.js";

// search_chats (#1629) is only as good as the keywords the model picks, which a fake chat can't show. Billed:
//   BEAN_LIVE_OPENAI_KEY=sk-... [BEAN_LIVE_MODEL=gpt-5.4-nano] pnpm --filter @bean/core exec vitest run search-chats.live
const key = process.env.BEAN_LIVE_OPENAI_KEY;
const model = process.env.BEAN_LIVE_MODEL ?? "gpt-4o-mini";

describe.skipIf(!key)(`asking about past chats (live, ${model})`, () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-live-search-")), "bean.db");
  afterAll(() => closeDb(file));
  const save = (n: number, title: string, lines: string[]): unknown => saveDesktopChat(file, {
    id: `${n}1111111-1111-4111-8111-111111111111`, title,
    itemsJson: JSON.stringify(lines.map((text, i) => ({ kind: i % 2 ? "reply" : "user", id: String(i), text }))),
  });
  save(1, "Home network options", [
    "Compare the Asus AX86U and the TP-Link BE550 for our house", "The BE550 reaches further; the AX86U is cheaper.",
    "ok let's go with the BE550", "Good pick: it covers the garage without an extra access point.",
  ]);
  save(2, "Dinner on Friday", ["What should I cook for six?", "A lasagna scales well; make it the night before."]);
  save(3, "牙医预约", ["帮我记一下牙医的建议", "张医生建议每晚用牙线，半年后复查。"]);
  const ask = (text: string) => converse({
    history: [], latestUserText: text, skills: [], projects: [], persona: DEFAULT_PERSONA, memories: [],
    actions: [searchChatsTool(file, () => undefined)],
    deps: { model, chat: makeOpenAIConverseWithClient(new OpenAI({ apiKey: key }) as never) },
  });

  it.each([
    ["which router did we end up choosing, and why?", /BE550/i, /garage|access point/i],
    ["what was that wifi box we settled on?", /BE550/i, /Home network options/i],
    ["what did we say I'd make for the guests?", /lasagna/i, /Dinner on Friday/i],
    ["上次牙医说了什么？", /牙线/, /牙医预约/],
  ])("%s", async (text, answer, detail) => {
    const { reply } = await ask(text);
    expect(reply, reply).toMatch(answer);
    expect(reply, reply).toMatch(detail);
  }, 90_000);

  it("says it couldn't find a chat that isn't there", async () => {
    const { reply } = await ask("which car insurance did we pick last month?");
    expect(reply, reply).toMatch(/couldn|could not|can't|cannot|didn't|not find|no saved/i);
  }, 90_000);
});
