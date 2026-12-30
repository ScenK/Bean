import { describe, expect, it } from "vitest";
import type { LiveCli } from "@bean/core";
import { ASK_LIMIT } from "@bean/core/handoff";
import { allRefused, fanBlocker, fanFrame, legText, liveBlocker, projectFan, refusalText, retryWarning, settleLeg, stampLive, withTargets, type DeliveryState } from "../src/renderer/components/chat/fan-out.js";
import { AGENT_NAMES } from "../src/renderer/shared/AgentAvatar.js";
import type { ChatItem, UserItem } from "../src/renderer/shared/chat-types.js";

const legs = (...xs: Array<[LiveCli, DeliveryState]>): Map<LiveCli, DeliveryState> => new Map(xs);
const row: UserItem = { kind: "user", id: "r", text: "go", targets: ["claude", "codex", "agy"] };

describe("fan-out legs (#1512)", () => {
  it("a reopen accepts on ack then receipt, or receipt first then ack (accepted straight away)", () => {
    const l = legs(["claude", { attempt: "a1", phase: "awaiting" }]);
    const acked = settleLeg(l, "claude", "a1", "delivered")!;
    expect(acked.get("claude")!.phase).toBe("delivered");
    expect(settleLeg(acked, "claude", "a1", "accepted")!.get("claude")!.phase).toBe("accepted");
    // Receipt first: the ack finds the receipt and accepts directly.
    expect(settleLeg(l, "claude", "a1", "accepted")!.get("claude")!.phase).toBe("accepted");
  });

  it("stale answers are ignored: another attempt's, or a leg already settled", () => {
    const l = legs(["codex", { attempt: "a2", phase: "awaiting" }]);
    expect(settleLeg(l, "codex", "a1", "refused", "late")).toBeUndefined(); // a Retry replaced attempt a1
    const done = settleLeg(l, "codex", "a2", "accepted")!;
    expect(settleLeg(done, "codex", "a2", "refused", "ended")).toBeUndefined(); // accepted never un-accepts
    const lost = settleLeg(l, "codex", "a2", "unknown")!;
    expect(settleLeg(lost, "codex", "a2", "refused")).toBeUndefined(); // unknown is never refused automatically
    expect(settleLeg(lost, "codex", "a2", "accepted")).toBeUndefined();
    expect(settleLeg(l, "agy", "a2", "accepted")).toBeUndefined(); // no such leg
  });

  it("reordered starts settle the same: total only when every leg is refused, never with an unknown one", () => {
    const start = legs(["claude", { attempt: "1", phase: "awaiting" }], ["codex", { attempt: "2", phase: "awaiting" }]);
    const a = settleLeg(settleLeg(start, "codex", "2", "refused", "x")!, "claude", "1", "refused", "y")!;
    const b = settleLeg(settleLeg(start, "claude", "1", "refused", "y")!, "codex", "2", "refused", "x")!;
    expect(a).toEqual(b);
    expect(allRefused(a)).toBe(true);
    expect(allRefused(settleLeg(start, "claude", "1", "refused")!)).toBe(false); // codex still in flight
    expect(allRefused(settleLeg(settleLeg(start, "claude", "1", "refused")!, "codex", "2", "unknown")!)).toBe(false);
  });

  it("the shared transcript sees only accepted agents; none yet = not there", () => {
    const l = legs(["claude", { attempt: "1", phase: "accepted" }], ["codex", { attempt: "2", phase: "awaiting" }], ["agy", { attempt: "3", phase: "unknown" }]);
    const withLives: UserItem = { ...row, lives: { claude: { session: "c", project: "" }, codex: { session: "x", project: "" } } };
    expect(projectFan(withLives, l)).toEqual([{ kind: "user", id: "r", text: "go", to: "claude", live: { session: "c", project: "" } }]);
    expect(projectFan(row, legs(["claude", { attempt: "1", phase: "awaiting" }]))).toEqual([]);
    expect(projectFan(row, undefined)).toEqual([row]);
    const all = legs(["claude", { attempt: "1", phase: "accepted" }], ["codex", { attempt: "2", phase: "accepted" }], ["agy", { attempt: "3", phase: "accepted" }]);
    expect(projectFan(row, all)).toEqual([row]);
  });

  it("readdressing keeps the canonical form and the kept agents' stamps; stamps land only on recipients", () => {
    const stamped: UserItem = { ...row, lives: { claude: { session: "c", project: "/p" }, agy: { session: "g", project: "/p" } } };
    expect(withTargets(stamped, ["claude", "codex"])).toEqual({ kind: "user", id: "r", text: "go", targets: ["claude", "codex"], lives: { claude: { session: "c", project: "/p" } } });
    expect(withTargets(stamped, ["agy"])).toEqual({ kind: "user", id: "r", text: "go", to: "agy", live: { session: "g", project: "/p" } });
    // A Retry's agent rejoins with its session.
    const single: UserItem = { kind: "user", id: "r", text: "go", to: "claude", live: { session: "c", project: "/p" } };
    expect(withTargets(single, ["claude", "codex"], { agent: "codex", stamp: { session: "x", project: "/p" } }))
      .toEqual({ kind: "user", id: "r", text: "go", targets: ["claude", "codex"], lives: { claude: { session: "c", project: "/p" }, codex: { session: "x", project: "/p" } } });
    expect(stampLive(single, "codex", { session: "x", project: "/p" })).toBe(single); // not (yet) sent to codex
    expect(stampLive(row, "codex", { session: "x", project: "" }).lives).toEqual({ codex: { session: "x", project: "" } });
    expect(stampLive(single, "claude", { session: "c2", project: "/p" }).live).toEqual({ session: "c2", project: "/p" });
  });

  it("each leg says who else got it; a refusal names the reason and any sibling that already replied", () => {
    expect(fanFrame("go", "codex", ["claude", "codex", "agy"])).toBe(`go\n\n(Also sent to Claude Code, ${AGENT_NAMES.agy} — each replies separately.)`);
    expect(refusalText("agy", "LIVE_CAP_REACHED: four sessions are open.")).toMatch(/didn't get this: LIVE_CAP_REACHED: four sessions are open$/);
    expect(refusalText("codex", "")).toBe("Codex didn't get this: no details");
  });

  it("a refusal with a long run of whitespace is trimmed in linear time (#1910)", () => {
    const reason = "a" + "\t".repeat(80_000) + "b";
    const start = performance.now();
    const text = refusalText("codex", `${reason}.`);
    expect(performance.now() - start).toBeLessThan(500); // backtracking took seconds
    expect(text === `Codex didn't get this: ${reason}`).toBe(true);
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

  it("a shared @bean row (#1513): Bean stays on it whoever accepts, and Bean alone is the plain form", () => {
    const mixed: UserItem = { kind: "user", id: "m", text: "go", targets: ["bean", "claude", "codex"] };
    expect(projectFan(mixed, legs(["claude", { attempt: "a", phase: "awaiting" }], ["codex", { attempt: "b", phase: "awaiting" }]))).toEqual([{ ...mixed, targets: ["bean"] }].map((r) => withTargets(r, ["bean"])));
    const one = projectFan(mixed, legs(["claude", { attempt: "a", phase: "accepted" }], ["codex", { attempt: "b", phase: "refused" }]))[0] as UserItem;
    expect(one.targets).toEqual(["bean", "claude"]);
    const alone = withTargets(mixed, ["bean"]);
    expect(alone.targets).toBeUndefined();
    expect(alone.to).toBeUndefined();
    expect(fanFrame("go", "claude", ["bean", "claude", "codex"])).toBe(`go\n\n(Also sent to ${AGENT_NAMES.bean}, Codex — each replies separately.)`);
  });

  it("legText expands only the user's own labels the receiving agent may read: its own or this send's staged (#1513)", () => {
    const labels = new Map([
      [1, { path: "/a.png", agent: "claude" as const }],
      [2, { path: "/b.png", agent: "agy" as const }],
      [3, { path: "/c.png", agent: "codex" as const }],
      [4, { path: "/d.png", agent: "claude" as const }],
    ]);
    const own = "see [Image #1] [Image #2] [Image #4]";
    const composed = `Replying to X:\n> [Image #3]\n\n${own}`;
    // #1 is Claude's: never Codex's. #3 is only quoted. #4 was staged for this send: everyone's.
    expect(legText(composed, own, labels, "claude", [4])).toBe(`${composed}\n\n[Image #1]: /a.png\n[Image #4]: /d.png`);
    expect(legText(composed, own, labels, "codex", [4])).toBe(`${composed}\n\n[Image #4]: /d.png`);
    expect(legText("plain", "plain", labels, "claude")).toBe("plain");
  });
});
