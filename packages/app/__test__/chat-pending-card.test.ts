// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";

// #1402: a card still waiting for your answer keeps its chat mounted on a switch — once the chat has a
// sidebar row to come back through.
describe("a pending card survives a chat switch", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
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
      chatThreadSave: vi.fn(async (t: { id: string; title: string }) => ({ id: t.id, title: t.title, updatedAt: new Date().toISOString() })),
      rememberOnClose: vi.fn(),
      setChatIncognito: vi.fn(),
      chat: vi.fn(async () => ({ reply: "Here's a draft:", model: "m", proposedNote: { title: "Draft", body: "B" } })),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? () => {} : async () => undefined),
    });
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

  it("a failed first save keeps a new chat's card shown, never hidden without a row", async () => {
    bean.chatThreadSave!.mockRejectedValue(new Error("disk full"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await askForNote();
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(card()?.value).toBe("My edit");
    expect(shown().textContent).toContain("Couldn't save this chat");
  });
});
