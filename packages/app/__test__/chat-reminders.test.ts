// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ReminderView } from "@bean/core";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";

describe("Home Reminders (#1364)", () => {
  const HOME = "4f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let list: ReminderView[] = [];

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const openHome = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open"));
  };
  const chip = (): Element | null => shownChat().querySelector(".bean-reminders-chip");

  beforeEach(() => {
    list = [
      { id: "meds", text: "take meds", at: "2026-12-14T13:30:00Z", schedule: "Weekdays at 8:30 AM (UTC)" },
      { id: "plumber", text: "call the plumber", at: "2026-12-18T20:00:00Z" },
    ];
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString(), home: true })),
      chatThreadGet: vi.fn(async () => ({ id: HOME, title: "Home", items: [], noteSlug: null, home: { posts: [] } })),
      homePending: vi.fn(async () => 0),
      chatMainSince: vi.fn(async () => ({ rows: [], cursor: 0, trimmed: false })),
      // The dial is off: Seeds hide, Reminders don't.
      getConfig: vi.fn(async () => ({ proactivity: "off" })),
      listReminders: vi.fn(async () => list),
      cancelReminder: vi.fn(async (id: string) => { const had = list.some((r) => r.id === id); list = list.filter((r) => r.id !== id); return had; }),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? () => {} : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("shows the chip with the dial off; Cancel vs Stop repeating; a row drops out after cancel", async () => {
    await openHome();
    expect(shownChat().querySelector(".bean-seeds-chip")).toBeNull();
    expect(chip()?.textContent).toBe("Reminders · 2");
    await click(chip());
    const rows = () => [...shownChat().querySelectorAll(".bean-reminders-pop .bean-reminder")];
    expect(rows().map((r) => r.querySelector(".bean-reminder-cancel")?.textContent)).toEqual(["Stop repeating", "Cancel"]);
    expect(rows()[0]!.textContent).toContain("Weekdays at 8:30 AM (UTC)");

    await click(rows()[0]!.querySelector(".bean-reminder-cancel"));
    expect(bean.cancelReminder).toHaveBeenCalledWith("meds");
    expect(rows().map((r) => r.querySelector(".bean-seed-text")?.textContent)).toEqual(["call the plumber"]);
    expect(chip()?.textContent).toBe("Reminders · 1");

    // Already gone elsewhere: a visible note, and the re-read drops it.
    list = [];
    bean.cancelReminder!.mockResolvedValueOnce(false);
    await click(rows()[0]!.querySelector(".bean-reminder-cancel"));
    expect(chip()).toBeNull();
  });

  it("no chip when nothing is pending", async () => {
    list = [];
    await openHome();
    expect(bean.listReminders).toHaveBeenCalled();
    expect(chip()).toBeNull();
  });
});
