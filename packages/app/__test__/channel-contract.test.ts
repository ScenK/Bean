import { describe, expect, it, vi } from "vitest";
import { argsOk, REMOTE_OPS } from "@bean/host";
import { LEGACY_V9_OPS, SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IPC, NO_CORE, isNoCore } from "../src/channels.js";
import { CHANNEL_CONTRACT, contractRefusal, guardIpc, registerNoCore } from "../src/channel-contract.js";
import { registerShellIpc, type ShellIpcDeps } from "../src/ipc.js";
import { PUSH_ROUTES } from "../src/push.js";

describe("service contract (#807)", () => {
  it("classifies every channel — a new one without an entry fails here", () => {
    expect(Object.keys(CHANNEL_CONTRACT).sort()).toEqual(Object.keys(IPC).sort());
    expect(contractRefusal("bean:not-a-channel", [], [])).toMatch(/not in the contract/);
  });

  it("a remote attach (#809) only reaches core channels, with the contract's arity", () => {
    for (const [name, op] of Object.entries(REMOTE_OPS)) {
      const c = (CHANNEL_CONTRACT as Record<string, (typeof CHANNEL_CONTRACT)[keyof typeof CHANNEL_CONTRACT]>)[name];
      expect(c?.owner, name).toBe("core");
      expect(c?.owner === "core" ? c.args.length : -1, name).toBe(op.args.length);
    }
    for (const denied of ["launch", "terminalStart", "chatOpenPath", "reportOpenPath", "revealInFinder", "workFileReveal", "pickProjectFolder"]) expect(Object.hasOwn(REMOTE_OPS, denied)).toBe(false);
    // Same guards both sides, except saveNoteImage (#1541): bytes locally, canonical base64 over the wire.
    expect(argsOk(REMOTE_OPS.saveNoteImage!.args, ["aGk="])).toBe(true);
    expect(argsOk(REMOTE_OPS.saveNoteImage!.args, [new Uint8Array([1])])).toBe(false);
  });

  it("every non-push, non-special core channel is a remote op (#1541: 125, #1565: 126, #1576: 127, #1579: 129, #1582: 132, #1583: 133, #1668: 140, #1671: 141, #1673: 143, #1760: 144, #1784: 148, #1849: 149, #1890: 154, #1891: 149, #1921: 153, #1924: 154, #1928: 143, #1942: 144, #1944: 145, #1945: 146, #1947: 148); host-bound and shell ones never are", () => {
    // Pushes travel core → shell (the attachment's events); handshake and dismissTask are the shell adapter's own.
    const PUSHES = new Set(["delegateEvent", "liveEvent", "planState", "cliAvailabilityChanged",
      "personaChanged", "taskStatus", "syncedChatEvent", "chatopsEvent",
      "roomChanged", "roomListChanged", "roomDeleted"]);
    const SPECIAL = new Set(["handshake", "dismissTask"]);
    const core = Object.entries(CHANNEL_CONTRACT).filter(([k, c]) => c.owner === "core" && !PUSHES.has(k) && !SPECIAL.has(k)).map(([k]) => k);
    expect(core).toHaveLength(148);
    // The rooms took these over (#1891, #1928).
    for (const gone of ["chatThreadSave", "chatMainSince", "chatBoundSince", "rememberOnClose", "chatIncognito",
      "chat", "chatStop", "delegateStart", "delegateCancel", "delegateRevoke", "chatSproutRun", "chatTodoDispatch",
      "sendToDestination", "routineDraftSave", "chatBoardConfirm", "chatGroupPauseConfirm"]) {
      for (const list of [IPC, CHANNEL_CONTRACT, REMOTE_OPS]) expect(Object.hasOwn(list, gone), gone).toBe(false);
      expect(SHELL_REMOTE_OPS).not.toContain(gone);
    }
    expect(core.filter((k) => !Object.hasOwn(REMOTE_OPS, k))).toEqual([]);
    expect(Object.keys(REMOTE_OPS).sort()).toEqual(core.sort());
    expect(CHANNEL_CONTRACT.claimPendingReview).toEqual({ owner: "shell" }); // #1950
    for (const [k, c] of Object.entries(CHANNEL_CONTRACT)) if (c.owner !== "core") expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(false);
    // Never config's raw key: getConfig over the wire blanks it.
    expect(REMOTE_OPS.getConfig!.run({ handlers: { getConfig: () => ({ openaiApiKey: "sk-secret" }) } } as never, -1 as never))
      .toEqual({ openaiApiKey: "" });
    // Plans (#1455): controls go over the wire; saving one as a Sprout too since #1539 (mount-checked).
    for (const k of ["planStart", "planControl"]) expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(true);
    expect(Object.hasOwn(REMOTE_OPS, "planGraduate")).toBe(true);
    for (const [action, ok] of [["continueExpired", true], ["cancel", false]] as const) { // #1643
      const args = ["p", action, 1, "", "m"];
      expect(contractRefusal(IPC.planControl, args, []) === undefined, action).toBe(ok);
      expect(argsOk(REMOTE_OPS.planControl!.args, args.slice(0, REMOTE_OPS.planControl!.args.length)), action).toBe(ok);
    }
  });

  it("a core-owned chat's rows change only inside the host (#1886): no channel takes a transcript action", () => {
    expect(Object.keys(CHANNEL_CONTRACT).filter((k) => /mutate|transcript|roomApply/i.test(k))).toEqual([]);
    const src = join(import.meta.dirname, "../src");
    const shell = readdirSync(src).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(src, f), "utf8")] as const);
    expect(shell.filter(([, text]) => /TranscriptAction|roomMutate/.test(text)).map(([f]) => f)).toEqual([]);
    // What a call may say about its chat is checked the same on both sides.
    const id = "a0000000-0000-4000-8000-000000000001";
    for (const [name, args, ok] of [
      ["saveSkill", ["a", "b", { chatId: id, cardId: "c" }], true], ["saveSkill", ["a", "b", { chatId: "x" }], false],
      ["liveSend", ["s", "t", "m", [], { userRowId: "u" }], true], ["liveSend", ["s", "t", "m", [], { row: {} }], false],
      ["roomSend", [{ chatId: id, mountId: "m", clientMsgId: id, message: "m", source: "typed" }], true], ["roomSend", [{ chatId: "x", mountId: "m", clientMsgId: id, message: "m", source: "typed" }], false],
    ] as const) {
      expect(contractRefusal(IPC[name], [...args], []) === undefined, name).toBe(ok);
      expect(argsOk(REMOTE_OPS[name]!.args, args), name).toBe(ok);
    }
  });

  it("End's flag on liveStop is guarded the same on both sides (#1925)", () => {
    for (const [args, ok] of [[["s", "m"], true], [["", "m", true], true], [["s", "m", false], false]] as const) {
      expect(contractRefusal(IPC.liveStop, [...args], []) === undefined).toBe(ok);
      expect(argsOk(REMOTE_OPS.liveStop!.args, [...args])).toBe(ok);
    }
  });

  it("a send to an agent names staged images by id, never by path (#1942)", () => {
    const id = "a0000000-0000-4000-8000-000000000001";
    for (const [staged, ok] of [[[{ id, label: 1, agent: "claude" }, { id, label: 2 }], true], [[{ id: "/a.png", label: 1 }], false], [[{ id, label: 1, path: "/a.png" }], false], [[{ id, label: 1, agent: "bean" }], false]] as const) {
      const send = ["s", "hi", "m", undefined, { staged }];
      const start = [{ agent: "claude", projectPath: "/p", ask: "hi", staged }, "m"];
      expect([contractRefusal(IPC.liveSend, send, []) === undefined, argsOk(REMOTE_OPS.liveSend!.args, send)]).toEqual([ok, ok]);
      expect([contractRefusal(IPC.liveStart, start, []) === undefined, argsOk(REMOTE_OPS.liveStart!.args, start)]).toEqual([ok, ok]);
    }
  });

  it("core-owned rooms (#1890): ops and pushes are guarded the same on both sides", () => {
    const key = { chatId: "a0000000-0000-4000-8000-000000000001", incarnation: "a0000000-0000-4000-8000-000000000002" };
    const cursor = { ...key, rev: 3 };
    const intent = { ...cursor, clientMsgId: key.incarnation, intent: { type: "setIncognito", on: true } };
    const send = { chatId: key.chatId, mountId: "m", clientMsgId: key.incarnation, message: "hi", source: "typed" };
    const card = { chatId: key.chatId, mountId: "m", clientMsgId: key.chatId, cardId: "c", do: "confirm", asNew: true, includeImages: false };
    const at = { chatId: key.chatId, mountId: "m", clientMsgId: key.incarnation };
    const ask = { ...at, message: "go", to: ["claude"], projectPath: "", picks: { claude: { fresh: true } }, create: {} };
    const stage = { ...at, do: "stage", image: { data: "aGk=", mimeType: "image/png" } };
    for (const [name, args, ok] of [
      ["roomSubscribe", [key.chatId, { mountId: "m" }], true], ["roomSubscribe", [key.chatId, { mountId: "m", sinceRev: 3 }], false], ["roomSubscribe", ["home", { mountId: "m" }], false],
      ["roomLoadOlder", [cursor, "i1", 50], true], ["roomLoadOlder", [cursor, "i1", 0], false],
      ["roomUnsubscribe", [key, "m"], true], ["roomUnsubscribe", [cursor, "m"], false],
      ["roomIntent", [intent], true], ["roomIntent", [{ ...intent, intent: { type: "card", step: "settle" } }], false],
      ["roomSend", [send], true], ["roomSend", [{ ...send, source: "loopback" }], false], ["roomSend", [{ ...send, settledTask: "t" }], false],
      ["roomSend", [{ ...send, jobId: "j" }], false], ["roomSend", [{ ...send, history: [] }], false], ["roomSend", [{ ...send, create: { noteSlug: "n", spinOff: { title: "T" } } }], true],
      ["roomStop", [{ chatId: key.chatId, turnId: "t" }], true], ["roomStop", [{ chatId: key.chatId, taskId: "t" }], true], ["roomStop", [{ chatId: key.chatId }], false],
      ["roomQueue", [{ chatId: key.chatId, id: "q", do: "resend" }], true], ["roomQueue", [{ chatId: key.chatId, id: "q", do: "run" }], false],
      ["roomDocument", [{ chatId: key.chatId, mountId: "m", pin: null }], true], ["roomDocument", [{ chatId: key.chatId, mountId: "m", pin: { data: "", filename: "a.pdf" } }], true], ["roomDocument", [{ chatId: key.chatId, mountId: "m" }], false],
      ["roomStageImage", [stage], true], ["roomStageImage", [{ ...stage, incarnation: key.incarnation, minLabel: 3, create: { incognito: true } }], true], ["roomStageImage", [{ ...stage, minLabel: 0 }], false],
      ["roomStageImage", [{ ...stage, image: "x" }], false], ["roomStageImage", [{ ...stage, path: "/x" }], false], ["roomStageImage", [{ ...stage, stickyPrivate: true }], false],
      ["roomStageImage", [{ ...at, do: "invalidate", stickyPrivate: true }], true], ["roomStageImage", [{ ...at, do: "invalidate", stickyPrivate: false }], false], ["roomStageImage", [{ ...at, chatId: "home", do: "invalidate" }], false],
      ["roomCard", [{ ...card, local: { skillName: "audit", rest: "" }, create: {} }], true], ["roomCard", [{ ...card, local: { skillName: "audit" } }], false], ["roomCard", [{ ...card, create: { title: "x" } }], false],
      ["roomCard", [card], true], ["roomCard", [{ ...card, edits: { kind: "send", pick: "o" } }], true], ["roomCard", [{ ...card, edits: { kind: "send" } }], false], ["roomCard", [{ ...card, do: "claim" }], false], ["roomCard", [{ ...card, actedBy: "mac" }], false],
      ["roomAgentSend", [ask], true], ["roomAgentSend", [{ ...ask, to: [] }], false], ["roomAgentSend", [{ ...ask, to: ["bean"] }], false], ["roomAgentSend", [{ ...ask, history: [] }], false],
      ["roomAgentSend", [{ ...at, incarnation: key.incarnation, retry: { rowId: "r", agent: "bean" } }], true], ["roomAgentSend", [{ ...at, retry: { rowId: "r", agent: "claude" } }], false],
      ["roomRelay", [{ ...at, incarnation: key.incarnation, enabled: true }], true], ["roomRelay", [{ ...at, enabled: true }], false], ["roomRelay", [{ ...at, incarnation: key.incarnation, enabled: "yes" }], false], ["roomRelay", [{ ...at, incarnation: key.incarnation, enabled: true, max: 99 }], false],
      ["homeMarkSeen", ["p1"], true], ["homeMarkSeen", [1], false],
    ] as const) {
      expect(contractRefusal(IPC[name], [...args], []) === undefined, name).toBe(ok);
      expect(argsOk(REMOTE_OPS[name]!.args, args), name).toBe(ok);
      expect(SHELL_REMOTE_OPS).toContain(name);
      expect(LEGACY_V9_OPS).not.toContain(name);
    }
    expect(contractRefusal(IPC.roomChanged, [{ type: "room", ...cursor, reset: true }], [])).toBeUndefined();
    expect(contractRefusal(IPC.roomChanged, [{ type: "room", ...cursor }], [])).toBeDefined();
    expect(contractRefusal(IPC.roomListChanged, [{ kind: "delete", id: key.chatId }], [])).toBeUndefined();
    expect(contractRefusal(IPC.roomDeleted, [{ ...key, reason: "deleted", device: "Mac" }], [])).toBeUndefined();
    expect([PUSH_ROUTES[IPC.roomChanged], PUSH_ROUTES[IPC.roomDeleted], PUSH_ROUTES[IPC.roomListChanged]]).toEqual(["mount", "mount", "broadcast"]);
  });

  it("planReassign (#1849) takes a plan, step, agent, generation and mount, and older cores are seen to lack it", () => {
    for (const [args, ok] of [[["p", "fix", "codex", 2, "m"], true], [["p", "fix", "codex", "2", "m"], false], [["p", "fix", 1, 2, "m"], false], [["p", "fix", "codex", 2], false]] as const) {
      expect(contractRefusal(IPC.planReassign, args, []) === undefined).toBe(ok);
      expect(argsOk(REMOTE_OPS.planReassign!.args, args)).toBe(ok);
    }
    expect(LEGACY_V9_OPS).not.toContain("planReassign");
    expect(SHELL_REMOTE_OPS).toContain("planReassign");
  });

  it("Take back / Check again / Take over (#1379) are the shell's own, never sent to a core", () => {
    for (const k of ["coreTakeBack", "coreTakeOver"] as const) {
      expect(CHANNEL_CONTRACT[k].owner, k).toBe("shell");
      expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(false);
    }
  });

  it("a remote shell reaches every Sprouts and todo-queue op (#983, #1534, #1535)", () => {
    // Every routines*/todos* channel (19 + 8) is remote now, with the contract's own guards.
    const sprouts = Object.keys(IPC).filter((k) => /^(routines|todos)/.test(k));
    expect(sprouts).toHaveLength(27);
    for (const key of sprouts) expect(Object.hasOwn(REMOTE_OPS, key), key).toBe(true);
    expect(Object.keys(REMOTE_OPS).filter((op) => /^routine|sprout|todo/i.test(op)).sort())
      .toEqual(["routineStop", ...sprouts].sort());
    const remoteOk = (k: string, ...args: unknown[]): boolean => argsOk(REMOTE_OPS[k]!.args, args);
    const localOk = (k: keyof typeof CHANNEL_CONTRACT, ...args: unknown[]): boolean => contractRefusal(IPC[k as keyof typeof IPC], args, []) === undefined;
    for (const ok of [remoteOk, localOk]) { // one run (#1681), or every run without it
      expect(ok("routineStop", "Nightly")).toBe(true);
      expect(ok("routineStop", "Nightly", "routine:Nightly:t1")).toBe(true);
      for (const bad of [null, 1, {}]) expect(ok("routineStop", "Nightly", bad)).toBe(false);
    }
    expect(remoteOk("routinesRetryLast", "Nightly", "rec-1")).toBe(true);
    expect(remoteOk("routinesRetryLast", "Nightly", 1)).toBe(false);
    expect(remoteOk("routinesPause", "Nightly", { resumeOn: "2026-12-22" })).toBe(true);
    expect(remoteOk("routinesPause", "Nightly", { skipNext: "yes" })).toBe(false);
    for (const ok of [remoteOk, localOk]) { // #1760
      for (const good of [{ at: "2026-12-26T22:00:00Z" }, { at: "2026-12-26T22:00:00Z", replaces: "2026-12-26T21:00:00Z" }, { cancel: "2026-12-26T22:00:00Z" }]) {
        expect(ok("routinesRunOnce", "Nightly", good)).toBe(true);
      }
      for (const bad of [undefined, {}, { at: 1 }, { at: "x", replaces: 1 }, { cancel: true }]) expect(ok("routinesRunOnce", "Nightly", bad)).toBe(false);
      expect(ok("routinesRunOnce", "Nightly", { cancel: "x" }, { surface: "teams" })).toBe(false); // the origin is the host's
    }
    expect(SHELL_REMOTE_OPS).toContain("routinesRunOnce");
    expect(LEGACY_V9_OPS).not.toContain("routinesRunOnce");
    expect(remoteOk("todosReorder", "t1", 3)).toBe(true);
    expect(remoteOk("todosReorder", "t1", "3")).toBe(false);
    expect(remoteOk("todosListAll")).toBe(true);
    expect(remoteOk("todosAdd", "Nightly", { text: "x" })).toBe(false);
    // The authoring ops (#1535) share the contract's watch/routine/brief guards exactly.
    const sprout = { name: "n", enabled: true, cron: "0 9 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} };
    const brief = { name: "w", trigger: "watch", sourceKind: "command", source: "PRs", steps: [], sinks: {}, missing: [] };
    const cases: [keyof typeof CHANNEL_CONTRACT, unknown[]][] = [
      ["routinesSave", [sprout]], ["routinesSave", [{ ...sprout, steps: "x" }]], ["routinesSave", [{ ...sprout, watch: { kind: "feed", command: "ls" } }]],
      ["routinesPreviewWatch", [{ kind: "feed", url: "https://f" }]], ["routinesPreviewWatch", [{ kind: "feed", command: "ls" }]],
      ["routinesEnableWatch", ["n", true]], ["routinesEnableWatch", ["n", "yes"]],
      ["routinesDraftBrief", ["watch PRs"]], ["routinesDraftBrief", ["watch PRs", brief]], ["routinesDraftBrief", ["watch PRs", { name: 1 }]],
      ["routinesBuild", [brief]], ["routinesBuild", [{ ...brief, sourceKind: "shell" }]], ["routinesBuild", [{ ...brief, trigger: "cron" }]],
      ["routinesDelete", ["n"]], ["routinesDelete", [1]], ["routinesSinkRecipients", []],
    ];
    for (const [k, args] of cases) expect(argsOk(REMOTE_OPS[k]!.args, args), `${k} ${JSON.stringify(args)}`).toBe(localOk(k, ...args));
    expect(cases.filter(([k, args]) => localOk(k, ...args)).length).toBe(8);
  });

  it("Seeds reach a remote shell (#1235) and the dial only takes its four levels", () => {
    for (const k of ["listSeeds", "resolveSeed", "undoSeed", "editSeed"]) expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(true);
    const remoteOk = (k: string, ...args: unknown[]): boolean => REMOTE_OPS[k]!.args.every((g, i) => g(args[i]));
    expect(remoteOk("resolveSeed", "s1", "dismissed", 3, "wrong")).toBe(true);
    expect(remoteOk("resolveSeed", "s1", "deleted", 3)).toBe(false);
    expect(remoteOk("undoSeed", "s1", "3")).toBe(false);
    expect(remoteOk("editSeed", "s1", "new words", 3)).toBe(true);
    expect(remoteOk("editSeed", "s1", 3)).toBe(false);
    const ok = (ch: keyof typeof IPC, ...args: unknown[]): boolean => {
      const c = CHANNEL_CONTRACT[ch];
      return c.owner === "core" && c.args.length >= args.length && c.args.every((g, i) => g(args[i]));
    };
    expect(ok("saveConfig", { proactivity: "high" })).toBe(true);
    expect(ok("saveConfig", { proactivity: "loud" })).toBe(false);
    expect(ok("resolveSeed", "s1", "dismissed", 3, "wrong")).toBe(true);
    expect(ok("resolveSeed", "s1", "deleted", 3)).toBe(false);
    expect(ok("undoSeed", "s1", "3")).toBe(false);
    expect(ok("editSeed", "s1", "new words", 3)).toBe(true);
    expect(ok("editSeed", "s1", "new words", "3")).toBe(false);
  });

  it("Home's Reminders (#1364) are core and reach a remote shell with the same arity", () => {
    for (const k of ["listReminders", "cancelReminder"] as const) {
      expect(CHANNEL_CONTRACT[k].owner, k).toBe("core");
      expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(true);
    }
    const c = CHANNEL_CONTRACT.cancelReminder;
    expect(c.owner === "core" && c.args.length).toBe(1);
    expect(REMOTE_OPS.cancelReminder!.args).toHaveLength(1);
    expect(REMOTE_OPS.cancelReminder!.args[0]!("r1")).toBe(true);
    expect(REMOTE_OPS.cancelReminder!.args[0]!(1)).toBe(false);
  });

  it("shiftReminder (#1631) is core, guarded the same locally and remotely, and advertised — never a legacy op", () => {
    const c = CHANNEL_CONTRACT.shiftReminder;
    expect(c.owner).toBe("core");
    const cases: [unknown[], boolean][] = [
      [["r1", "skip", "2026-12-14T13:30:00Z"], true], [["r1", "resume", "2026-12-14T13:30:00Z"], true],
      [["r1", "pause", "2026-12-14T13:30:00Z"], false], [[1, "skip", "2026-12-14T13:30:00Z"], false], [["r1", "skip"], false],
    ];
    for (const [args, ok] of cases) {
      expect(contractRefusal(IPC.shiftReminder, args, []) === undefined, JSON.stringify(args)).toBe(ok);
      expect(argsOk(REMOTE_OPS.shiftReminder!.args, args), JSON.stringify(args)).toBe(ok);
    }
    expect(SHELL_REMOTE_OPS).toContain("shiftReminder");
    expect(LEGACY_V9_OPS).not.toContain("shiftReminder");
    expect(LEGACY_V9_OPS).toHaveLength(56);
  });

  it("snoozeSeed (#1655) is core, guarded the same locally and remotely, and advertised — never a legacy op", () => {
    expect(CHANNEL_CONTRACT.snoozeSeed.owner).toBe("core");
    const cases: [unknown[], boolean][] = [
      [["s1", "tomorrow", 1], true], [["s1", "next-week", 1], true], [["s1", "wake", 1], true],
      [["s1", "2026-12-28", 1], false], [[1, "wake", 1], false], [["s1", "wake", "1"], false], [["s1", "wake"], false],
    ];
    for (const [args, ok] of cases) {
      expect(contractRefusal(IPC.snoozeSeed, args, []) === undefined, JSON.stringify(args)).toBe(ok);
      expect(argsOk(REMOTE_OPS.snoozeSeed!.args, args), JSON.stringify(args)).toBe(ok);
    }
    expect(SHELL_REMOTE_OPS).toContain("snoozeSeed");
    expect(LEGACY_V9_OPS).not.toContain("snoozeSeed");
  });

  it("the signals board and `force` (#1668): the same guards locally and remotely, advertised, never a legacy op", () => {
    const cases: [keyof typeof IPC, unknown[], boolean][] = [
      ["boardList", [{ section: "signals" }], true], ["boardList", [{ section: "events", after: "e1", limit: 10 }], true],
      ["boardList", [{ section: "groups" }], true], ["boardList", [{ section: "other" }], false], ["boardList", [], false],
      ["groupHold", [{ action: "pause", group: "ops", version: 0, until: null }], true], ["groupHold", [{ action: "resume", group: "ops", version: 1 }], true],
      ["groupHold", [{ action: "pause", group: "ops", version: 0 }], false], ["groupHold", [{ action: "clear", group: "ops", version: 0 }], false],
      ["boardSet", [{ action: "set", key: "k", version: 0, value: "v" }], true], ["boardSet", [{ action: "unpin", key: "k", version: 2, shadowAt: "t" }], true],
      ["boardSet", [{ action: "dismissRejection", id: "r1" }], true], ["boardSet", [{ action: "set", key: "k", value: "v" }], false],
      ["boardSet", [{ action: "drop", key: "k", version: 0 }], false],
      ["routinesDropHeld", ["n", "2026-12-01T07:00:00.000Z"], true], ["routinesDropHeld", ["n"], false],
      ["routinesRunNow", ["n"], true], ["routinesRunNow", ["n", true], true], ["routinesRunNow", ["n", "yes"], false], ["routinesRunNow", ["n", true, 1], false],
      ["routinesCheckNow", ["n"], true], ["routinesCheckNow", ["n", true], true], ["routinesCheckNow", ["n", 1], false],
      ["routinesRetryLast", ["n", "r"], true], ["routinesRetryLast", ["n", "r", true], true], ["routinesRetryLast", ["n", true], false],
    ];
    for (const [k, args, ok] of cases) {
      expect(contractRefusal(IPC[k], args, []) === undefined, `${k} ${JSON.stringify(args)}`).toBe(ok);
      expect(argsOk(REMOTE_OPS[k]!.args, args), `${k} ${JSON.stringify(args)}`).toBe(ok);
    }
    for (const k of ["boardList", "boardSet", "routinesDropHeld", "groupHold"]) {
      expect(SHELL_REMOTE_OPS).toContain(k);
      expect(LEGACY_V9_OPS).not.toContain(k);
    }
  });

  it("works (#1784): the same strict guards locally and remotely, advertised, never a legacy op", () => {
    const text = "x".repeat(4_000);
    const cases: [keyof typeof IPC, unknown[], boolean][] = [
      ["workList", [{ section: "waiting" }], true], ["workList", [{ section: "library", project: "P", q: text, kind: "auto", undeclared: true, sort: "bytes" }, "c"], true],
      ["workList", [{ section: "recent", since: "2026-12-27T00:00:00Z" }], true], ["workList", [], false], ["workList", [{ section: "all" }], false],
      ["workList", [{ section: "library", q: `${text}x` }], false], ["workList", [{ section: "library", kind: "other" }], false], ["workList", [{ section: "library", limit: 5 }], false],
      ["workList", [{ section: "library", undeclared: "yes" }], false], ["workList", [{ section: "waiting" }, 1], false],
      ["workGet", ["w"], true], ["workGet", [1], false], ["workGet", ["w", 1], false],
      ["workAct", ["w", { kind: "accept", entryId: "e" }], true], ["workAct", ["w", { kind: "done", entryId: "e" }], true], ["workAct", ["w", { kind: "dismiss" }], true],
      ["workAct", ["w", { kind: "reopen" }], true], ["workAct", ["w", { kind: "rename", text }], true], ["workAct", ["w", { kind: "removeFile", fileId: "f" }], true],
      ["workAct", ["w", { kind: "delete" }], false], ["workAct", ["w", { kind: "accept" }], false], ["workAct", ["w", { kind: "accept", entryId: 1 }], false],
      ["workAct", ["w", { kind: "dismiss", entryId: "e" }], false], ["workAct", ["w", { kind: "rename", text: `${text}x` }], false], ["workAct", ["w", "dismiss"], false],
      ["workAct", [{ kind: "dismiss" }], false], ["workFile", ["w", "f"], true], ["workFile", ["w"], false], ["workFile", ["w", 1], false],
    ];
    for (const [k, args, ok] of cases) {
      expect(contractRefusal(IPC[k], args, []) === undefined, `${k} ${JSON.stringify(args).slice(0, 80)}`).toBe(ok);
      expect(argsOk(REMOTE_OPS[k]!.args, args), `${k} ${JSON.stringify(args).slice(0, 80)}`).toBe(ok);
    }
    expect(contractRefusal(IPC.workFileReveal, ["w", "f"], ["pathOpen"])).toBeUndefined(); // #1787: this machine's Finder only
    expect(contractRefusal(IPC.workFileReveal, ["w", "f"], [])).toMatch(/needs the host's pathOpen capability/);
    expect(contractRefusal(IPC.workFileReveal, ["w"], ["pathOpen"])).toBeDefined();
    for (const k of ["workList", "workGet", "workAct", "workFile"]) {
      expect(SHELL_REMOTE_OPS).toContain(k);
      expect(LEGACY_V9_OPS).not.toContain(k);
    }
  });

  it("channel project grants (#1255) are core and reach a remote shell with the same guards", () => {
    for (const k of ["channelProjectsList", "channelProjectsSet"] as const) {
      expect(CHANNEL_CONTRACT[k].owner, k).toBe("core");
      expect(Object.hasOwn(REMOTE_OPS, k), k).toBe(true);
    }
    const c = CHANNEL_CONTRACT.channelProjectsSet;
    const local = (...args: unknown[]): boolean => c.owner === "core" && c.args.every((g, i) => g(args[i]));
    const remote = (...args: unknown[]): boolean => REMOTE_OPS.channelProjectsSet!.args.every((g, i) => g(args[i]));
    for (const args of [["discord", "c1", ["/a"]], ["teams", "c1", []], ["slack", "c1", []], ["discord", "c1", "/a"], ["discord", 1, []]]) {
      expect(local(...args), JSON.stringify(args)).toBe(remote(...args));
    }
    expect(local("slack", "c1", [])).toBe(false);
  });

  it("chat reactions (#1286) are core and reach a remote shell with the same guards", () => {
    expect(CHANNEL_CONTRACT.chatReact.owner).toBe("core");
    const c = CHANNEL_CONTRACT.chatReact;
    const local = (...args: unknown[]): boolean => c.owner === "core" && c.args.every((g, i) => g(args[i]));
    const remote = (...args: unknown[]): boolean => REMOTE_OPS.chatReact!.args.every((g, i) => g(args[i]));
    const req = { messageId: "post:p1", emoji: "✅", text: "Dentist?" };
    for (const args of [[req, "m1"], [{ ...req, removed: true }, "m1"], [{ ...req, removed: "yes" }, "m1"], [{ messageId: "p", emoji: "👍" }, "m1"], [req, 1]]) {
      expect(local(...args), JSON.stringify(args)).toBe(remote(...args));
    }
    expect(local(req, "m1")).toBe(true);
    expect(local({ messageId: "p", emoji: "👍" }, "m1")).toBe(false);
  });

  it("bot Start/Stop (#1538) are core and reach a remote shell with the same guards", () => {
    for (const k of ["chatopsStart", "chatopsStop"] as const) {
      const c = CHANNEL_CONTRACT[k];
      expect(c.owner, k).toBe("core");
      const local = (...args: unknown[]): boolean => c.owner === "core" && args.length === c.args.length && c.args.every((g, i) => g(args[i]));
      const remote = (...args: unknown[]): boolean => args.length === REMOTE_OPS[k]!.args.length && REMOTE_OPS[k]!.args.every((g, i) => g(args[i]));
      for (const args of [["discord"], ["teams"], ["slack"], [1], []]) expect(local(...args), `${k} ${JSON.stringify(args)}`).toBe(remote(...args));
      expect(local("teams")).toBe(true);
    }
  });

  it("a bubble's translate (#1322) is core and reaches a remote shell with the same guard", () => {
    const c = CHANNEL_CONTRACT.translate;
    expect(c.owner).toBe("core");
    const local = (...args: unknown[]): boolean => c.owner === "core" && c.args.every((g, i) => g(args[i]));
    const remote = (...args: unknown[]): boolean => REMOTE_OPS.translate!.args.every((g, i) => g(args[i]));
    for (const args of [["hi"], [42], [{ toString: 0 }], []]) expect(local(...args), JSON.stringify(args)).toBe(remote(...args));
    expect(local("hi")).toBe(true);
  });

  it("every channel main registers or the preload calls is in IPC (no string-literal side doors)", () => {
    const src = ["ipc.ts", "main.ts", "avatar-window.ts", "preload.ts"].map((f) => readFileSync(join(__dirname, "../src", f), "utf8")).join("\n");
    expect(src).not.toMatch(/ipc(Main|Renderer)\.(on|handle|send|invoke)\(\s*["'`]/);
  });

  it("pushes the shell's own windows get stay shell; mount and broadcast pushes are core or host-bound", () => {
    for (const [channel, route] of Object.entries(PUSH_ROUTES)) {
      const key = (Object.keys(IPC) as (keyof typeof IPC)[]).find((k) => IPC[k] === channel)!;
      if (route === "window") expect(CHANNEL_CONTRACT[key].owner).toBe("shell");
    }
  });

  it("rejects a malformed call before its handler runs: invokes throw, sends drop", () => {
    const handles = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const ons = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const ipc = guardIpc({ handle: (c, f) => { handles.set(c, f as never); }, on: (c, f) => { ons.set(c, f as never); } }, []);
    const fn = vi.fn(() => "ok");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ipc.handle(IPC.updateMemory, fn);
    ipc.on(IPC.liveStop, fn);
    ipc.handle(IPC.getTheme, fn);
    const e = { sender: { id: 1 } };
    expect(() => handles.get(IPC.updateMemory)!(e, "id", 42)).toThrow(/malformed payload on bean:update-memory/);
    expect(() => handles.get(IPC.updateMemory)!(e, "id", "text", "extra")).toThrow(/malformed/);
    ons.get(IPC.liveStop)!(e, { mountId: "x" }, "t");
    expect(fn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dropped — malformed payload on bean:live-stop/));
    expect(handles.get(IPC.updateMemory)!(e, "id", "text")).toBe("ok");
    expect(handles.get(IPC.getTheme)!(e, "anything")).toBe("ok"); // shell: not the host's to check
    warn.mockRestore();
  });

  it("checks an object payload's required fields, not just that it's an object", () => {
    const fn = vi.fn();
    const handles = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    const ipc = guardIpc({ handle: (c, f) => { handles.set(c, f as never); }, on: () => {} }, []);
    for (const ch of [IPC.saveConfig, IPC.saveProjects, IPC.roomSend]) ipc.handle(ch, fn);
    const call = (ch: string, ...a: unknown[]) => () => handles.get(ch)!({ sender: { id: 1 } }, ...a);
    expect(call(IPC.saveConfig, { openaiApiKey: 42 })).toThrow(/malformed/);
    expect(call(IPC.saveProjects, [{ name: 42, path: false }])).toThrow(/malformed/);
    const send = { chatId: "a0000000-0000-4000-8000-000000000001", mountId: "m", clientMsgId: "a0000000-0000-4000-8000-000000000002", message: "hi", source: "typed" };
    expect(call(IPC.roomSend, {})).toThrow(/malformed/);
    expect(call(IPC.roomSend, { ...send, message: 1 })).toThrow(/malformed/);
    // #1508: coRecipients = distinct allowlisted live CLIs, at most 4.
    for (const bad of [["claude", "claude"], ["bean"], "codex", ["claude", "codex", "opencode", "agy", "codex"]]) {
      expect(call(IPC.roomSend, { ...send, coRecipients: bad })).toThrow(/malformed/);
    }
    expect(fn).not.toHaveBeenCalled();
    const config = {
      openaiApiKey: "k", model: "m", terminalApp: "", editorApp: "", delegateCli: "", systemControls: false,
      disabledClis: [], webSearch: false, autoMemory: true, gitName: "", gitEmail: "",
    };
    call(IPC.saveConfig, config)();
    call(IPC.saveConfig, { routineDigestContext: true })(); // retired key from an older peer (#1066): passes, ignored
    call(IPC.saveConfig, { homeDiscordDm: true, homeTeamsDm: false })(); // an older shell's retired keys (#1184) pass
    call(IPC.saveConfig, {})(); // a patch (#812): changes nothing, keeps the key
    call(IPC.saveProjects, [{ name: "bean", path: "/p", skills: ["a"] }])();
    call(IPC.roomSend, send)();
    call(IPC.roomSend, { ...send, coRecipients: ["claude", "codex", "opencode", "agy"] })();
    expect(fn).toHaveBeenCalledTimes(7);
    // Events too.
    const all = ["systemControls", "terminalHandoff", "pty", "pathOpen"] as const;
    expect(contractRefusal(IPC.delegateEvent, [{ taskId: 42, type: "done", result: "" }], all)).toMatch(/malformed/);
    expect(contractRefusal(IPC.delegateEvent, [{ taskId: "t", type: "done", result: "" }], all)).toBeUndefined();
    expect(contractRefusal(IPC.routinesPreviewWatch, [{ kind: "feed", command: "ls" }], all)).toMatch(/malformed/);
    expect(contractRefusal(IPC.routinesPreviewWatch, [{ kind: "command", command: "ls" }], all)).toBeUndefined();
    const sprout = { name: "s", enabled: true, cron: "0 8 * * *", steps: [], sinks: {} };
    expect(contractRefusal(IPC.routinesSave, [{ ...sprout, projects: ["/w/app"] }], all)).toBeUndefined();
    expect(contractRefusal(IPC.routinesSave, [{ ...sprout, projects: "/w/app" }], all)).toMatch(/malformed/);
  });

  it("gates a host-bound channel on the host's capability", () => {
    expect(contractRefusal(IPC.revealInFinder, ["/tmp"], ["pty"])).toMatch(/needs the host's pathOpen capability/);
    expect(contractRefusal(IPC.revealInFinder, ["/tmp"], ["pathOpen"])).toBeUndefined();
    expect(contractRefusal(IPC.reportOpenPath, ["/tmp"], ["pty"])).toMatch(/needs the host's pathOpen capability/);
    expect(contractRefusal(IPC.reportOpenPath, ["/tmp"], ["pathOpen"])).toBeUndefined();
    expect(contractRefusal(IPC.chatOpenPath, ["/tmp", "m", undefined], ["pathOpen"])).toBeUndefined();
    expect(contractRefusal(IPC.terminalStop, ["m"], ["pty"])).toBeUndefined(); // optional trailing tab
    expect(contractRefusal(IPC.chatopsStart, ["slack"], [])).toMatch(/malformed/);
  });
});

describe("no core attached (#810)", () => {
  const ownerOf = (channel: string) => {
    const key = (Object.keys(IPC) as (keyof typeof IPC)[]).find((k) => IPC[k] === channel)!;
    return CHANNEL_CONTRACT[key].owner;
  };

  it("every core and host-bound invoke rejects with the one NO_CORE error; no shell channel is taken", () => {
    const handles = new Map<string, () => unknown>();
    registerNoCore({ handle: (c, f) => { handles.set(c, f as never); } });
    for (const [key, c] of Object.entries(CHANNEL_CONTRACT)) {
      const channel = IPC[key as keyof typeof IPC];
      expect(handles.has(channel), key).toBe(c.owner !== "shell");
    }
    let err: unknown;
    try { handles.get(IPC.listNotes)!(); } catch (e) { err = e; }
    expect(isNoCore(err)).toBe(true);
    // What a renderer sees: Electron wraps the main-side error.
    expect(isNoCore(new Error(`Error invoking remote method 'bean:list-notes': Error: ${NO_CORE}`))).toBe(true);
    expect(isNoCore(new Error("boom"))).toBe(false);
  });

  it("the shell half registers only shell channels, so it boots with or without a core", () => {
    const channels: string[] = [];
    const fake = { handle: (c: string) => { channels.push(c); }, on: (c: string) => { channels.push(c); } };
    registerShellIpc(fake, {} as ShellIpcDeps);
    expect(channels.length).toBeGreaterThan(0);
    for (const c of channels) expect(ownerOf(c), c).toBe("shell");
  });
});
