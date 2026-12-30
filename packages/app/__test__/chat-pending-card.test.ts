// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { DatabaseSync } from "node:sqlite";
import { roomBean } from "./room-bean.js";

// #1402: a card still waiting for your answer keeps its chat mounted on a switch — once the chat has a
// sidebar row to come back through.
describe("a pending card survives a chat switch", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let chats: ReturnType<typeof roomBean>;
  let root: HTMLDivElement;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const askForNote = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "note this";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    const title = shown().querySelector(".bean-card input.bean-input--boxed") as HTMLInputElement;
    title.value = "My edit";
    await act(async () => { title.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const card = (): HTMLInputElement | null => shown().querySelector(".bean-card input.bean-input--boxed");

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      chat: vi.fn(async () => ({ reply: "Here's a draft:", model: "m", proposedNote: { title: "Draft", body: "B" } })),
    };
    chats = roomBean(bean);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("keeps the chat hidden with the card and its edits, and marks its row Awaiting your OK", async () => {
    await askForNote();
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(card()).toBeNull();
    const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.querySelector('[aria-label="Awaiting your OK"]'));
    expect(row).toBeDefined();
    expect(bean.chatRelease).not.toHaveBeenCalled();
    await click(row!.querySelector(".bean-chat-sidebar-open"));
    expect(card()?.value).toBe("My edit");
    expect(card()?.disabled).toBe(false);
  });

  it("a new chat that can't be saved starts no turn: it says why and keeps the words", async () => {
    const db = new DatabaseSync(chats.dbFile);
    db.exec("CREATE TRIGGER full BEFORE INSERT ON desktop_chats BEGIN SELECT RAISE(FAIL, 'disk full'); END");
    db.close();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "note this";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(bean.chat).not.toHaveBeenCalled();
    expect(shown().textContent).toContain("Couldn't save this chat: disk full");
    expect(ta.value).toBe("note this");
  });
});
