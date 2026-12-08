import { describe, expect, it } from "vitest";
import type { ConverseDeps } from "@bean/core";
import { buildTranslate, MAX_TRANSLATIONS } from "../src/translate.js";
import { REMOTE_OPS } from "../src/remote.js";

describe("host translate (#1322)", () => {
  it("runs on the configured model, refuses past the in-flight cap, and frees a slot on resolve and reject", async () => {
    const pending: Array<{ ok: (s: string) => void; fail: (e: Error) => void }> = [];
    const models: string[] = [];
    const converse: ConverseDeps["chat"] = (a) => {
      models.push(a.model);
      return new Promise((ok, fail) => pending.push({ ok: (content) => ok({ content, toolCalls: [] }), fail }));
    };
    const translate = buildTranslate({ converse, getModel: () => "gpt-x" });
    const runs = Array.from({ length: MAX_TRANSLATIONS }, () => translate("hi"));
    await expect(translate("hi")).rejects.toThrow("Too many translations running — try again in a moment.");
    expect(pending).toHaveLength(MAX_TRANSLATIONS);
    expect(models.every((m) => m === "gpt-x")).toBe(true);

    pending[0]!.ok("你好");
    expect(await runs[0]).toBe("你好");
    pending[1]!.fail(new Error("boom"));
    await expect(runs[1]).rejects.toThrow("boom");
    const a = translate("one");
    const b = translate("two");
    await expect(translate("three")).rejects.toThrow(/Too many/);
    for (const p of pending.slice(2)) p.ok("ok");
    await Promise.all([runs[2], runs[3], a, b]);
    // A refused-before-model input frees its slot too.
    await expect(translate(" ")).rejects.toThrow("Nothing to translate.");
    const c = translate("again");
    pending.at(-1)!.ok("done");
    expect(await c).toBe("done");
  });

  it("is a remote op guarded to one string", () => {
    const ok = (...args: unknown[]): boolean => REMOTE_OPS.translate!.args.length === args.length && REMOTE_OPS.translate!.args.every((g, i) => g(args[i]));
    expect(ok("hi")).toBe(true);
    expect(ok(5)).toBe(false);
    expect(ok({ toString: 0 })).toBe(false);
  });
});
