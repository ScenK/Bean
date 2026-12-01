import { expect, test } from "vitest";
import { makeDmEpisodes, type DmEpisodeDeps } from "../src/chatops/dm-episodes.js";
import type { Memory } from "../src/memory/memory.js";

function rig() {
  let t = 0;
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const prompts: string[] = [];
  const saved: Memory[] = [];
  let auto = true;
  let offDuringCall = false;
  const deps: DmEpisodeDeps = {
    model: "m",
    chat: async ({ messages }) => {
      prompts.push(String(messages.at(-1)?.content ?? ""));
      if (offDuringCall) auto = false;
      return { content: "", toolCalls: [{ name: "remember", args: { text: `fact ${prompts.length}` } }] };
    },
    loadMemories: async () => [],
    appendMemories: async (m) => { saved.push(...m); },
    loadProjects: async () => [],
    autoMemoryEnabled: async () => auto,
    now: () => t,
    setTimer: (fn, ms) => { const e = { fn, ms, live: true }; timers.push(e); return () => { e.live = false; }; },
  };
  const ep = makeDmEpisodes(deps);
  const say = (text: string) => ep.add({
    conversationId: "d1", speakerId: "u1", owner: true, recall: "u1",
    turns: [{ role: "user", content: text, source: "typed" }, { role: "assistant", content: `re: ${text}` }],
  });
  const fire = async (): Promise<void> => {
    for (const e of timers.filter((x) => x.live)) { e.live = false; e.fn(); }
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    ep, say, fire, timers, prompts, saved,
    at: (ms: number) => { t = ms; },
    off: () => { auto = false; }, offDuringCall: () => { offDuringCall = true; },
  };
}

test("a DM episode waits 10 min of silence, at most 60 min from its first line", async () => {
  const r = rig();
  r.say("one");
  r.at(55 * 60_000);
  r.say("two");
  expect(r.timers.filter((x) => x.live).map((x) => x.ms)).toEqual([5 * 60_000]);
  await r.fire();
  expect(r.prompts).toHaveLength(1);
  // The owner's episode saves under the owner subject (#1215), not the surface's platform id.
  expect(r.saved.map((m) => [m.text, m.subjectId])).toEqual([["fact 1", "bean:owner"]]);
});

test("the last episode's lines ride as non-citable context; /new drops them", async () => {
  const r = rig();
  r.say("one");
  await r.fire();
  r.at(20 * 60_000);
  r.say("two");
  await r.fire();
  expect(r.prompts[1]).toContain("[1] You: one\n[2] Bean: re: one\n--- new ---\n[3] You: two");
  r.ep.end("d1");
  r.say("three");
  await r.fire();
  expect(r.prompts[2]).toContain("--- new ---\n[1] You: three");
});

test("autoMemory off before the flush or during the call writes nothing", async () => {
  const r = rig();
  r.say("one");
  r.off();
  await r.fire();
  expect(r.prompts).toEqual([]);
  const s = rig();
  s.offDuringCall();
  s.say("one");
  await s.fire();
  expect(s.prompts).toHaveLength(1);
  expect(s.saved).toEqual([]);
});

test("a forget drops the speaker's episodes already queued or in flight; others still write", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const saved: Memory[] = [];
  const timers: (() => void)[] = [];
  const ep = makeDmEpisodes({
    model: "m",
    chat: async ({ messages }) => {
      const p = String(messages.at(-1)?.content ?? "");
      if (p.includes("block")) await gate;
      return { content: "", toolCalls: [{ name: "remember", args: { text: p.includes("oat") ? "Prefers oat milk" : "Other fact" } }] };
    },
    loadMemories: async () => [], loadProjects: async () => [],
    appendMemories: async (m) => { saved.push(...m); },
    autoMemoryEnabled: async () => true,
    setTimer: (fn) => { timers.push(fn); return () => {}; },
  });
  const turn = (speakerId: string, text: string) => ep.add({
    conversationId: `d-${speakerId}`, speakerId, owner: speakerId === "u1", recall: speakerId,
    turns: [{ role: "user", content: text, source: "typed" }],
  });
  turn("mia", "block on this");
  turn("u1", "I prefer oat milk");
  for (const fn of timers.splice(0)) fn(); // mia's episode in flight, the owner's queued behind it
  ep.forgot("u1", ["Prefers oat milk"]);
  release();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(saved.map((m) => [m.text, m.subjectId])).toEqual([["Other fact", "mia"]]);
});
