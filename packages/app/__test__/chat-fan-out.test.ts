import { describe, expect, it } from "vitest";
import { ASK_LIMIT } from "@bean/core/handoff";
import { fanFrame, stampLive, withTargets } from "@bean/core/chat-transcript";
import { fanBlocker, liveBlocker, retryWarning } from "../src/renderer/components/chat/fan-out.js";
import { stagedRefs } from "../src/renderer/components/chat/staged-images.js";
import { AGENT_NAMES } from "../src/renderer/shared/AgentAvatar.js";
import type { ChatItem, UserItem } from "../src/renderer/shared/chat-types.js";

const row: UserItem = { kind: "user", id: "r", text: "go", targets: ["claude", "codex", "agy"] };

describe("fan-out (#1512)", () => {
  it("readdressing keeps the canonical form and the kept agents' stamps; stamps land only on recipients", () => {
    const stamped: UserItem = { ...row, lives: { claude: { session: "c", project: "/p" }, agy: { session: "g", project: "/p" } } };
    expect(withTargets(stamped, ["claude", "codex"])).toEqual({ kind: "user", id: "r", text: "go", targets: ["claude", "codex"], lives: { claude: { session: "c", project: "/p" } } });
    expect(withTargets(stamped, ["agy"])).toEqual({ kind: "user", id: "r", text: "go", to: "agy", live: { session: "g", project: "/p" } });
    expect(withTargets({ ...row, targets: ["bean", "claude"] }, ["bean"])).toEqual({ kind: "user", id: "r", text: "go" }); // Bean alone is the plain form (#1513)
    // A Retry's agent rejoins with its session.
    const single: UserItem = { kind: "user", id: "r", text: "go", to: "claude", live: { session: "c", project: "/p" } };
    expect(withTargets(single, ["claude", "codex"], { agent: "codex", stamp: { session: "x", project: "/p" } }))
      .toEqual({ kind: "user", id: "r", text: "go", targets: ["claude", "codex"], lives: { claude: { session: "c", project: "/p" }, codex: { session: "x", project: "/p" } } });
    expect(stampLive(single, "codex", { session: "x", project: "/p" })).toBe(single); // not (yet) sent to codex
    expect(stampLive(row, "codex", { session: "x", project: "" }).lives).toEqual({ codex: { session: "x", project: "" } });
    expect(stampLive(single, "claude", { session: "c2", project: "/p" }).live).toEqual({ session: "c2", project: "/p" });
  });

  it("each leg says who else got it", () => {
    expect(fanFrame("go", "codex", ["claude", "codex", "agy"])).toBe(`go\n\n(Also sent to Claude Code, ${AGENT_NAMES.agy} — each replies separately.)`);
  });

  it("Retry's warning reads the transcript as it is now: siblings that finished a reply since the row", () => {
    const items: ChatItem[] = [
      { kind: "reply", id: "old", text: "earlier", agent: "claude" },
      { kind: "user", id: "r", text: "go", targets: ["claude", "agy"] },
      { kind: "reply", id: "a1", text: "", agent: "agy", streaming: true },
    ];
    expect(retryWarning(items, "r", "codex")).toBe(""); // nothing finished since the row
    items.push({ kind: "reply", id: "c1", text: "done", agent: "claude" });
    expect(retryWarning(items, "r", "codex")).toBe("Codex will see Claude Code's reply".replace(/^/, " — "));
    expect(retryWarning(items, "gone", "codex")).toBe("");
  });

  it("pre-flight holds the whole send: bare, disabled, /skill compatibility, pathless PDF, stopping, too long (#1513)", () => {
    const base = { to: ["claude", "codex"] as const, bare: false, images: false, enabled: ["claude", "codex"], exiting: () => false, askFor: () => "go" };
    expect(fanBlocker({ ...base, to: [...base.to] })).toBeUndefined();
    // Bean beside agents, images and a compatible /skill all go now.
    expect(fanBlocker({ ...base, to: ["bean", "claude"] })).toBeUndefined();
    expect(fanBlocker({ ...base, to: [...base.to], images: true })).toBeUndefined();
    expect(fanBlocker({ ...base, to: [...base.to], skill: { kind: "skill", name: "review", target: "terminal" } })).toBeUndefined();
    expect(fanBlocker({ ...base, to: ["bean", "claude"], skill: { kind: "skill", name: "tidy", target: "chat" } })).toBeUndefined();
    expect(fanBlocker({ ...base, to: [...base.to], bare: true })).toBe("Add a message to send to Claude Code, Codex.");
    expect(fanBlocker({ ...base, to: ["bean", "claude"], bare: true })).toBe(`Add a message to send to ${AGENT_NAMES.bean}, Claude Code.`);
    expect(fanBlocker({ ...base, to: [...base.to], enabled: ["claude"] })).toBe("Codex isn't installed or is turned off in Settings.");
    // Incompatible /skill combinations, upfront.
    expect(fanBlocker({ ...base, to: [...base.to], skill: { kind: "unknown", slug: "nope" } })).toBe('No skill "nope" — check the / menu.');
    expect(fanBlocker({ ...base, to: [...base.to], skill: { kind: "ambiguous", slug: "r", names: ["r", "R"] } })).toMatch(/matches more than one skill/);
    expect(fanBlocker({ ...base, to: ["bean", "claude"], skill: { kind: "skill", name: "review", target: "terminal" } })).toMatch(/runs as a background agent/);
    expect(fanBlocker({ ...base, to: ["claude", "opencode"], enabled: ["claude", "opencode"], skill: { kind: "skill", name: "web", browser: true } })).toMatch(/needs the browser; opencode can't/);
    expect(fanBlocker({ ...base, to: [...base.to], images: true, skill: { kind: "skill", name: "review" } })).toMatch(/without images/);
    // A pending PDF with no path while Bean is a recipient: the agents would get nothing.
    expect(fanBlocker({ ...base, to: ["bean", "claude"], pdfNoPath: true })).toMatch(/no file path/);
    expect(fanBlocker({ ...base, to: [...base.to], exiting: (a) => a === "codex" })).toMatch(/^Codex is still stopping/);
    expect(fanBlocker({ ...base, to: [...base.to], askFor: (a) => (a === "codex" ? "x".repeat(ASK_LIMIT + 1) : "go") })).toMatch(/too long/);
    // One agent gets the same stopping / length checks; an ask not composed yet (a /skill) isn't measured.
    expect(liveBlocker({ to: ["claude"], exiting: () => true, askFor: () => "go" })).toMatch(/^Claude Code is still stopping/);
    expect(liveBlocker({ to: ["claude"], exiting: () => false, askFor: () => "x".repeat(ASK_LIMIT + 1) })).toMatch(/too long/);
    expect(liveBlocker({ to: ["claude"], exiting: () => false, askFor: () => undefined })).toBeUndefined();
  });


  it("a leg names only the user's own labels, and says whose each one is unless this send staged it for everyone (#1513)", () => {
    const labels = new Map([1, 2, 3, 4].map((n) => [n, { id: `i${n}`, agent: n === 2 ? "agy" as const : "claude" as const }]));
    // #3 is only quoted; #4 was staged for this send.
    expect(stagedRefs("see [Image #1] [Image #2] [Image #4]", labels, [4])).toEqual([{ id: "i1", label: 1, agent: "claude" }, { id: "i2", label: 2, agent: "agy" }, { id: "i4", label: 4 }]);
  });
});
