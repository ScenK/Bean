import { describe, expect, it } from "vitest";
import { syncedRowKeys, translatableText, translateError, translationStore, type Translation } from "../src/renderer/components/chat/translate.js";
import { normalizeForSave } from "../src/renderer/components/chat/chat-thread.js";
import { chatTurns } from "../src/renderer/components/chat/agent-mode.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import type { SyncedChatRow } from "@bean/core";

const deferred = () => {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("chat Translate (#1323)", () => {
  it("offers Translate on user, finished reply, Home post/pulse and DM bubbles — display over text", () => {
    expect(translatableText({ kind: "user", id: "u", text: "long instruction", display: "short" })).toBe("short");
    expect(translatableText({ kind: "user", id: "u", text: "还没读", beanQueued: true })).toBe("还没读");
    expect(translatableText({ kind: "user", id: "u", text: "(image)" })).toBeUndefined();
    expect(translatableText({ kind: "user", id: "u", text: "(PDF)" })).toBeUndefined();
    expect(translatableText({ kind: "user", id: "u", text: "(file)" })).toBeUndefined();
    // History's markers for a bare image/document send are no text either; a caption keeps its bubble's text.
    for (const text of ["(image)\n[image attached]", "[image attached]", "(PDF)\n[PDF attached: a.pdf]"]) {
      expect(translatableText({ kind: "dm", id: "d", seq: 1, via: "discord", role: "user", text }), text).toBeUndefined();
    }
    expect(translatableText({ kind: "user", id: "u", text: "look\n[image attached]" })).toBe("look\n[image attached]");
    expect(translatableText({ kind: "reply", id: "r", text: "done", display: "shown" })).toBe("shown");
    expect(translatableText({ kind: "reply", id: "r", text: "par", streaming: true })).toBeUndefined();
    expect(translatableText({ kind: "reply", id: "r", text: "", tail: ["Read a.ts"] })).toBeUndefined();
    expect(translatableText({ kind: "post", id: "p", postId: "p", sprout: "s", at: "", text: "digest" })).toBe("digest");
    expect(translatableText({ kind: "post", id: "p", postId: "p", sprout: "", at: "", text: "noticed", postKind: "pulse" })).toBe("noticed");
    for (const role of ["user", "bean", "agent"] as const) {
      expect(translatableText({ kind: "dm", id: "d", seq: 1, via: "discord", role, text: "hi" })).toBe("hi");
    }
    expect(translatableText({ kind: "dm", id: "d", seq: 1, via: "teams", role: "status", text: "live start" })).toBeUndefined();
    expect(translatableText({ kind: "status", id: "s", text: "x", tone: "info" })).toBeUndefined();
  });

  it("keys synced rows by content, so /new or compaction dropping earlier rows keeps each row's key", () => {
    const rows: SyncedChatRow[] = [
      { role: "user", text: "ok" },
      { role: "bean", text: "hello" },
      { role: "user", text: "ok", name: "Ann" },
      { role: "bean", text: "bye" },
    ];
    const before = syncedRowKeys(rows);
    expect(new Set(before).size).toBe(4);
    const after = syncedRowKeys(rows.slice(1));
    expect(after[0]).toBe(before[1]);
    expect(after[2]).toBe(before[3]);
    // The speaker name never enters the key: Ann's "ok" is now the first "ok" row.
    expect(after[1]).toBe(before[0]);
  });

  it("maps failures to fixed copy, never the raw error", () => {
    const cases: Array<[string, string, boolean]> = [
      ["Error invoking remote method 'bean:translate': Error: translate is not allowed over a remote attach.", "This core is too old to translate — update it.", false],
      ["translate needs a newer core — update the core in About.", "This core is too old to translate — update it.", false],
      ["translate isn't available on remote cores yet.", "Translate isn't available on this core.", false],
      ["Too long to translate (20,000 character limit).", "Too long to translate (20,000 character limit).", false],
      ["Not connected to mini — reconnecting.", "Offline — reconnect to translate.", true],
      ["Too many translations running — try again in a moment.", "Too many translations running — try again in a moment.", true],
      ["401 Incorrect API key provided: sk-abc", "Couldn't translate.", true],
    ];
    for (const [raw, error, retry] of cases) expect(translateError(new Error(raw))).toEqual({ error, retry });
  });

  it("hiding mid-flight then translating again drops the first call's late answer", async () => {
    const calls = [deferred(), deferred()];
    let n = 0;
    let shown: ReadonlyMap<string, Translation> = new Map();
    const store = translationStore(() => calls[n++]!.promise, (m) => { shown = m; });
    store.toggle("r1", "你好");
    expect(shown.get("r1")).toEqual({ status: "loading" });
    store.toggle("r1", "你好");
    expect(shown.has("r1")).toBe(false);
    store.toggle("r1", "你好");
    calls[1]!.resolve("Hello (fresh)");
    await tick();
    calls[0]!.resolve("Hello (stale)");
    await tick();
    expect(shown.get("r1")).toEqual({ status: "done", text: "Hello (fresh)" });
    // Hidden while in flight: the answer never brings it back.
    store.toggle("r1", "你好");
    expect(shown.has("r1")).toBe(false);
  });

  it("a failure shows mapped copy and Try again replaces it in one call", async () => {
    let fail = true;
    let shown: ReadonlyMap<string, Translation> = new Map();
    const store = translationStore(async (t) => { if (fail) throw new Error("boom"); return `EN ${t}`; }, (m) => { shown = m; });
    store.toggle("k", "早");
    await tick();
    expect(shown.get("k")).toEqual({ status: "error", error: "Couldn't translate.", retry: true });
    fail = false;
    store.retry("k", "早");
    await tick();
    expect(shown.get("k")).toEqual({ status: "done", text: "EN 早" });
  });

  it("never reaches saved history or the model's turns", async () => {
    const items: ChatItem[] = [
      { kind: "user", id: "u", text: "你好吗" },
      { kind: "reply", id: "r", text: "很好" },
    ];
    let shown: ReadonlyMap<string, Translation> = new Map();
    const store = translationStore(async () => "TRANSLATED", (m) => { shown = m; });
    for (const it of items) store.toggle(it.id, translatableText(it)!);
    await tick();
    expect(shown.size).toBe(2);
    expect(JSON.stringify(normalizeForSave(items))).not.toContain("TRANSLATED");
    expect(JSON.stringify(chatTurns(items))).not.toContain("TRANSLATED");
  });
});
