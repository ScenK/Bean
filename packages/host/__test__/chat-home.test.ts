import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deleteDesktopChat, getDesktopChat, groupDesktopChats, HOME_THREAD_ID, listDesktopChats, renameDesktopChat, renameDesktopChatGroup, saveDesktopChat, starDesktopChat,
} from "@bean/core";
import { buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";

// Home (#960, #976) as a thread, over a real bean.db. What lands in it: room-ingest.test.ts.
function setup() {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-home-")), "bean.db");
  const persona = { name: "Pip" };
  const threads = buildChatThreadHandlers({
    dbFile, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
    renameDesktopChatGroup, listDesktopChats, blocksDelete: () => undefined, personaName: () => persona.name,
  });
  return { dbFile, threads, persona, home: HOME_THREAD_ID };
}

describe("Home thread", () => {
  it("is named after the persona on get and list, whatever title it was stored under (#1001)", () => {
    const { dbFile, threads, persona, home } = setup();
    saveDesktopChat(dbFile, { id: home, title: "Home", itemsJson: "[]" });
    expect(threads.list().find((t) => t.id === home)).toMatchObject({ title: "Pip", home: true });
    persona.name = "Mr. Bean";
    expect(threads.get("b", HOME_TARGET)).toEqual({ id: home, title: "Mr. Bean" });
    expect(threads.list().find((t) => t.id === home)).toMatchObject({ title: "Mr. Bean" });
  });

  it("opens before anything was saved in it, in one chat at a time", () => {
    const { threads, home } = setup();
    expect(threads.get("a", HOME_TARGET)).toMatchObject({ id: home });
    expect(() => threads.get("b", HOME_TARGET)).toThrow(/already open/);
    expect(() => threads.bind("b", home)).toThrow(/already open/);
    threads.release("a");
    expect(threads.get("b", HOME_TARGET)).toMatchObject({ id: home });
  });

  it("can't be deleted, starred, renamed, grouped or taken off the record", () => {
    const { threads, home } = setup();
    threads.get("a", HOME_TARGET);
    expect(() => threads.star(home, true)).toThrow(/Home/);
    expect(() => threads.rename(home, "x")).toThrow(/Home/);
    expect(() => threads.group([home], "g")).toThrow(/Home/);
    expect(threads.latch("a")).toBe(false);
    expect(threads.offRecord("a")).toBe(false);
    threads.release("a");
    expect(() => threads.delete(home)).toThrow(/Home/);
  });

  it("an old daily Home is plain history: no flag, deletable", () => {
    const { dbFile, threads } = setup();
    const daily = "11111111-1111-4111-8111-111111111111";
    saveDesktopChat(dbFile, { id: daily, title: "Home · Nov 18", itemsJson: "[]" });
    const t = threads.get("b", daily);
    expect(t).toMatchObject({ id: daily, title: "Home · Nov 18" });
    expect(threads.list()[0]).not.toHaveProperty("home");
    threads.release("b");
    threads.delete(daily);
    expect(getDesktopChat(dbFile, daily)).toBeUndefined();
  });
});
