// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { closeCard, switchCard } from "../src/renderer/components/chat/ChatWindow.js";
import { commandList, leaveTitle } from "../src/renderer/components/chat/ChatSession.js";

// #664/#675: every running terminal command (one per busy tab) joins the window-close card and the
// off-the-record leave card.
describe("close and leave cards", () => {
  it("command list: one, two, three-plus", () => {
    expect(commandList(["npm"])).toBe("npm");
    expect(commandList(["npm", "vim"])).toBe("npm and vim");
    expect(commandList(["npm", "vim", "top"])).toBe("npm, vim + 1 more");
    expect(commandList(["npm", "vim", "top", "make"])).toBe("npm, vim + 2 more");
  });

  it("one chat, terminals only: names the commands", () => {
    expect(closeCard([{ delegates: 0, terminal: ["pnpm"] }]))
      .toEqual({ title: "pnpm is still running in the terminal — closing stops it.", stop: "Stop & close" });
    expect(closeCard([{ delegates: 0, terminal: ["npm", "vim"] }]))
      .toEqual({ title: "npm and vim are still running in this chat's terminals — closing stops them.", stop: "Stop & close" });
    expect(closeCard([{ delegates: 0, terminal: ["npm", "vim", "top"] }]).title)
      .toBe("npm, vim + 1 more are still running in this chat's terminals — closing stops them.");
  });

  it("terminal + delegate, terminal + live: each command counts, generic wording", () => {
    expect(closeCard([{ delegates: 1, terminal: ["pnpm"] }]))
      .toEqual({ title: "Closing stops 2 tasks in 1 chat.", stop: "Stop & close" });
    expect(closeCard([{ delegates: 0, live: ["claude"], terminal: ["pnpm"] }]))
      .toEqual({ title: "Closing stops 2 tasks in 1 chat.", stop: "Stop & close" });
    expect(closeCard([{ delegates: 1, terminal: ["npm", "vim"] }]).title).toBe("Closing stops 3 tasks in 1 chat.");
  });

  it("several chats: every command counts with delegates and live sessions", () => {
    expect(closeCard([{ delegates: 0, terminal: ["pnpm"] }, { delegates: 0, terminal: ["vite"] }]).title).toBe("Closing stops 2 tasks in 2 chats.");
    expect(closeCard([{ delegates: 0, terminal: ["npm", "vim"] }, { delegates: 0, terminal: ["vite"] }]).title).toBe("Closing stops 3 tasks in 2 chats.");
    expect(closeCard([{ delegates: 0, terminal: ["npm", "vim", "top"] }, { delegates: 0, live: ["codex"] }]).title).toBe("Closing stops 4 tasks in 2 chats.");
    expect(closeCard([{ delegates: 2, terminal: ["pnpm"] }, { delegates: 0, live: ["codex"] }]).title).toBe("Closing stops 4 tasks in 2 chats.");
  });

  it("queued messages alone (#1435): says they'd be dropped; with other work they count as tasks", () => {
    expect(closeCard([{ delegates: 0, queued: 1 }])).toEqual({ title: "A message you queued hasn't been sent yet — closing drops it.", stop: "Close anyway" });
    expect(closeCard([{ delegates: 0, queued: 1 }, { delegates: 0, queued: 2 }]).title).toBe("3 messages you queued haven't been sent yet — closing drops them.");
    expect(closeCard([{ delegates: 1, queued: 1 }]).title).toBe("Closing stops 2 tasks in 1 chat.");
  });

  it("without a terminal the existing wording holds", () => {
    expect(closeCard([{ delegates: 1 }]).title).toBe("A delegated task is still running — closing will stop it.");
    expect(closeCard([{ delegates: 0, live: ["claude"] }]).stop).toBe("End Claude Code session & close");
  });

  it("Bean's own turn counts when it ends with the window (#1926)", () => {
    expect(closeCard([{ delegates: 0, turn: true }]).title).toBe("Bean is still answering in this chat — closing stops it.");
    expect(closeCard([{ delegates: 0, turn: true, live: ["claude"] }]).title).toBe("Closing stops 2 tasks in 1 chat.");
    expect(closeCard([{ delegates: 0, turn: true, queued: 1 }]).title).toBe("Closing stops 2 tasks in 1 chat.");
  });

  it("detaching from a remote core says what goes on there (#1926)", () => {
    const more = "Bean's other work continues on me@box.";
    expect(closeCard([{ delegates: 0, live: ["claude"], terminal: ["pnpm"] }], "me@box"))
      .toEqual({ title: `Closing stops 2 tasks in 1 chat. ${more}`, stop: "Stop & close" });
    expect(closeCard([{ delegates: 0, plan: true }], "me@box").title).toContain(more);
    expect(closeCard([{ delegates: 1 }], "me@box").title).not.toContain(more); // a private chat's
    expect(closeCard([{ delegates: 0, live: ["claude"] }]).title).not.toContain("continues");
  });

  it("leave card: one, two, three-plus commands, with and without a task", () => {
    expect(leaveTitle({ delegates: 0, terminal: ["pnpm"] })).toBe("Leaving discards this chat and stops pnpm in its terminal.");
    expect(leaveTitle({ delegates: 0, queued: 2 })).toBe("Leaving discards this chat and the messages you queued.");
    expect(leaveTitle({ delegates: 0, terminal: ["npm", "vim"] })).toBe("Leaving discards this chat and stops npm and vim in its terminals.");
    expect(leaveTitle({ delegates: 0, terminal: ["npm", "vim", "top"] })).toBe("Leaving discards this chat and stops npm, vim + 1 more in its terminals.");
    expect(leaveTitle({ delegates: 1 })).toBe("Leaving discards this chat and stops its task.");
    expect(leaveTitle({ delegates: 0, live: ["claude"], terminal: ["pnpm"] })).toBe("Leaving discards this chat and stops its task and pnpm in its terminal.");
    expect(leaveTitle({ delegates: 1, terminal: ["npm", "vim"] })).toBe("Leaving discards this chat and stops its task and npm and vim in its terminals.");
    expect(leaveTitle({ delegates: 0 })).toBeUndefined();
  });

  it("leaving a local core (#1950): what stops there, plus this window's terminals", () => {
    const live = { kind: "live", name: "Claude Code · bean" };
    expect(switchCard({ to: "studio", items: [live, { kind: "routine", name: "nightly" }, live, { kind: "plan", name: "1 chat plan(s) waiting for approval" }] }, 0))
      .toEqual({ title: "Switching to studio stops 2 agents, 1 plan waiting for approval and 1 sprout on this Mac.", stop: "Stop & switch" });
    expect(switchCard({ to: "studio", items: [{ kind: "plan", name: "2 chat plan(s) running" }] }, 1).title)
      .toBe("Switching to studio stops 2 running plans and 1 terminal command on this Mac.");
    expect(switchCard({ to: "studio", items: [{ kind: "chat", name: "Chat" }] }, 0).title).toBe("Switching to studio stops 1 reply on this Mac.");
    // A sprout run by hand is a starting request too, until it ends: one thing, counted once.
    const run = [{ kind: "routine", name: "nightly" }, { kind: "request", name: "1 start request(s) in progress" }];
    expect(switchCard({ to: "studio", items: run }, 0).title).toBe("Switching to studio stops 1 sprout on this Mac.");
    expect(switchCard({ to: "studio", items: [run[1]!] }, 0).title).toBe("Switching to studio stops 1 other task on this Mac.");
  });
});
