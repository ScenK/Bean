import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { afterAll, describe, expect, it } from "vitest";
import { converse, type ChatTurn } from "../src/converse.js";
import { closeDb } from "../src/db.js";
import { listNotesTool, loadNotes, retrieveNoteTool, saveNote, searchNotes } from "../src/note-store.js";
import { makeOpenAIConverseWithClient } from "../src/openai-chat.js";
import { DEFAULT_PERSONA } from "../src/persona.js";

// list_notes (#1659): results aren't kept in history, so "the second one" works only if the model's own reply
// kept the titles, which a fake chat can't show. Billed:
//   BEAN_LIVE_OPENAI_KEY=sk-... [BEAN_LIVE_MODEL=gpt-5.4-nano] pnpm --filter @bean/core exec vitest run list-notes.live
const key = process.env.BEAN_LIVE_OPENAI_KEY;
const model = process.env.BEAN_LIVE_MODEL ?? "gpt-4o-mini";

describe.skipIf(!key)(`listing notes by asking (live, ${model})`, () => {
  const file = join(mkdtempSync(join(tmpdir(), "bean-live-notes-")), "bean.db");
  afterAll(() => closeDb(file));

  it("lists, opens the second one in a follow-up, then drafts an update to it", async () => {
    const at = (d: number) => () => new Date(2026, 11, d, 12);
    await saveNote(file, { title: "Reading list", body: "## Open questions\n- [ ] Finish Dune?" }, at(2));
    const trip = await saveNote(file, { title: "Trip planning", body: "## Summary\nLisbon in May.\n\n## Open questions\n- [ ] Book the hotel?" }, at(18));
    await saveNote(file, { title: "Kitchen renovation", body: "## Open questions\n- [ ] Which tiles?\n- [ ] Who installs them?" }, at(21));
    await saveNote(file, { title: "Done list", body: "- [x] all of it" }, at(20));
    const history: ChatTurn[] = [];
    const ask = async (text: string) => {
      const out = await converse({
        history: [...history], latestUserText: text, skills: [], projects: [], persona: DEFAULT_PERSONA, memories: [], noteUpdateAvailable: true,
        actions: [retrieveNoteTool((q) => searchNotes(file, q), () => loadNotes(file)), listNotesTool(() => loadNotes(file), [])],
        deps: { model, chat: makeOpenAIConverseWithClient(new OpenAI({ apiKey: key }) as never) },
      });
      history.push({ role: "user", content: text, source: "typed" }, { role: "assistant", content: out.reply });
      return out;
    };
    const { reply: listed } = await ask("Which of my notes still have open questions?");
    expect(listed, listed).toMatch(/Kitchen renovation[\s\S]*Trip planning[\s\S]*Reading list/);
    expect(listed, listed).not.toContain("Done list");
    const { reply: opened } = await ask("Open the second one");
    expect(opened, opened).toMatch(/Lisbon|hotel/i);
    const { proposedNote } = await ask("Tick off the first question in it");
    expect(proposedNote?.slug).toBe(trip);
    expect(proposedNote?.body).toMatch(/- \[x\] Book the hotel/i);
  }, 180_000);
});
