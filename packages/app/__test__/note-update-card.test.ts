// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";

// #1428: Bean drafts an update to a note it read this turn — the card names the note and the version
// change and lists the changed lines; saving never links an unlinked chat (Home included).
describe("note update card", () => {
  const LINKED = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let version = 3;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    if (!el) throw new Error("no element");
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const button = (label: string): Element | undefined => [...shown().querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const chip = (): string | undefined => shown().querySelector(".bean-chat-notechip")?.textContent ?? undefined;
  const ask = async (): Promise<void> => {
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "add passport renewal to my trip checklist";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const note = () => ({ slug: "trip", title: "Trip checklist", version, body: "- [ ] tickets\n- [ ] passport renewal", project: undefined });

  beforeEach(() => {
    version = 3;
    bean = {
      getModel: vi.fn(async () => "m"),
      // A local core with its handshake in: the confirm cards' ops are known to run (#1540).
      coreStatus: vi.fn(async () => ({ kind: "local" })),
      handshake: vi.fn(async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] })),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => [{ id: LINKED, title: "trip planning", updatedAt: new Date().toISOString(), agents: [], starred: false }]),
      chatThreadSave: vi.fn(async (t: { id: string; title: string }) => ({ id: t.id, title: t.title, updatedAt: new Date().toISOString() })),
      chatThreadGet: vi.fn(async (id: string) => (id === LINKED
        ? { id: LINKED, title: "trip planning", items: [{ kind: "reply", id: "item-1", text: "restored reply" }], noteSlug: "trip" }
        : { id, title: "Bean", items: [], noteSlug: null })),
      listNotes: vi.fn(async () => [note()]),
      saveNote: vi.fn(async () => { version++; return "trip"; }),
      chat: vi.fn(async () => ({
        reply: "Here's the update:", model: "m",
        proposedNote: {
          title: "Trip checklist", body: "- [ ] tickets\n- [ ] passport renewal", slug: "trip", baseVersion: 3,
          originalTitle: "Trip checklist", added: ["- [ ] passport renewal"], removed: ["- [ ] old line"],
        },
      })),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k === "chatThreadTake" && t.chatThreadGet ? (id: string, mountId: string) => (t.chatThreadGet as (...a: string[]) => unknown)(id, mountId) : k.startsWith("on") ? () => {} : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("names the target and versions, lists the changed lines, and leaves an unlinked chat unlinked", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await ask();
    const card = shown().querySelector(".bean-card")!;
    expect(card.querySelector(".bean-delegate-title")?.textContent).toBe("Update note");
    // The overwrite target sits on its own wrapping line, never ellipsized in the header.
    expect(card.querySelector("[aria-label=Updates]")?.textContent).toBe('"Trip checklist" · v3 → v4');
    expect([...card.querySelectorAll(".bean-diff-add")].map((d) => d.textContent)).toEqual(["+ - [ ] passport renewal"]);
    expect([...card.querySelectorAll(".bean-diff-del")].map((d) => d.textContent)).toEqual(["- - [ ] old line"]);
    expect((card.querySelector("textarea") as HTMLTextAreaElement).value).toContain("- [ ] tickets");
    expect(button("Save as new note")).toBeDefined();

    await click(button("Update note"));
    expect(bean.saveNote!.mock.calls[0]![0]).toMatchObject({ slug: "trip", expectedVersion: 3 });
    expect(shown().textContent).toContain('✓ Saved to Notes — "Trip checklist"');
    expect(chip()).toBeUndefined();
  });

  it("a stale version is refused with a redraft hint and links nothing; Save as new note still saves", async () => {
    bean.saveNote!.mockRejectedValueOnce(new Error("Error invoking remote method 'saveNote': NoteChangedError: note trip changed since Bean read it"));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await ask();
    await click(button("Update note"));
    expect(shown().textContent).toContain("This note changed since Bean read it — ask again to redraft.");
    expect(chip()).toBeUndefined();

    await click(button("Save as new note"));
    const draft = bean.saveNote!.mock.calls[1]![0] as { slug?: string; expectedVersion?: number };
    expect(draft.slug).toBeUndefined();
    expect(draft.expectedVersion).toBeUndefined();
    expect(chip()).toBeUndefined();
  });

  it("a chat already linked to the note shows the refreshed version after the update", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes("trip planning"));
    await click(row?.querySelector(".bean-chat-sidebar-open"));
    await flush(); // the restore awaits the thread, then listNotes
    expect(chip()).toContain("v3");
    await ask();
    await click(button("Update note"));
    expect(chip()).toContain("v4");
  });

  // #1541: an older core keeps a chat's note link on every save (keepNote), so its chip offers no ✕.
  it("the linked-note chip's ✕ shows only where the core runs listNotes", async () => {
    for (const [ops, unlink] of [[SHELL_REMOTE_OPS, true], [SHELL_REMOTE_OPS.filter((o) => o !== "listNotes"), false]] as const) {
      bean.coreStatus = vi.fn(async () => ({ kind: "remote", state: "attached", host: "me@box" }));
      bean.handshake = vi.fn(async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [], ops }));
      vi.resetModules(); // the capabilities module keeps the last handshake
      const { ChatWindow: Fresh } = await import("../src/renderer/components/chat/ChatWindow.js");
      await act(async () => { render(h(Fresh, {}), root); });
      await flush();
      const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes("trip planning"));
      await click(row?.querySelector(".bean-chat-sidebar-open"));
      await flush();
      expect(chip(), String(unlink)).toContain("v3");
      expect(shown().querySelector(".bean-chat-unlink") !== null, String(unlink)).toBe(unlink);
      render(null, root);
    }
  });
});
