// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ReminderShiftResult, ReminderView } from "@bean/core";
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

  const pop = (): Element | null => shownChat().querySelector(".bean-reminders-pop");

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
      coreStatus: vi.fn(async () => ({ kind: "local" })),
      handshake: vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: [] })),
      shiftReminder: vi.fn(async (): Promise<ReminderShiftResult> => ({ outcome: "missing" })),
      cancelReminder: vi.fn(async (id: string) => { const had = list.some((r) => r.id === id); list = list.filter((r) => r.id !== id); return had; }),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k === "chatThreadTake" && t.chatThreadGet ? (id: string, mountId: string) => (t.chatThreadGet as (...a: string[]) => unknown)(id, mountId) : k.startsWith("on") ? () => {} : async () => undefined),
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

    // Cancelling the last one closes the popover and hides the chip.
    await click(rows()[0]!.querySelector(".bean-reminder-cancel"));
    expect(pop()).toBeNull();
    expect(chip()).toBeNull();
  });

  const NEXT = "2026-12-15T13:30:00Z";
  const meds = (): HTMLElement => shownChat().querySelector<HTMLElement>(".bean-reminders-pop .bean-reminder")!;
  const when = (): string => meds().querySelector(".bean-reminder-when")!.textContent!;
  const actions = (row: Element = meds()): string => row.querySelector(".bean-seed-actions")!.textContent!;
  const button = (label: string): HTMLButtonElement | undefined => [...meds().querySelectorAll("button")].find((b) => b.textContent === label);
  const alert = (): string | undefined => shownChat().querySelector(".bean-reminders-pop [role=alert]")?.textContent ?? undefined;
  const setMeds = (patch: Partial<ReminderView>): void => { list = list.map((r) => (r.id === "meds" ? { ...r, ...patch } : r)); };
  const openPopover = async (): Promise<void> => { await openHome(); await click(chip()); };

  it("Skip next → Skipped · Undo → back; reopened, a skip reads as paused with Resume now (#1631)", async () => {
    const AT = list[0]!.at;
    bean.shiftReminder!.mockImplementation(async (_id: string, action: string): Promise<ReminderShiftResult> => {
      if (action === "skip") { setMeds({ at: NEXT, paused: true }); return { outcome: "skipped", text: "take meds", at: NEXT, skipped: AT }; }
      setMeds({ at: AT, paused: undefined });
      return { outcome: "resumed", text: "take meds", at: AT };
    });
    await openPopover();
    const plain = when();
    expect(plain).toMatch(/^Next /);
    expect(actions()).toBe("Skip nextStop repeating");
    expect(actions(meds().nextElementSibling!)).toBe("Cancel"); // a one-off is unchanged

    await click(button("Skip next"));
    expect(bean.shiftReminder).toHaveBeenLastCalledWith("meds", "skip", AT);
    expect(when()).toMatch(/^Next /);
    expect(when()).not.toBe(plain);
    expect(actions()).toBe("Skipped · UndoStop repeating");

    // A double-click's second click lands on Undo: ignored.
    await act(async () => { button("Undo")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })); });
    await flush();
    expect(bean.shiftReminder).toHaveBeenCalledTimes(1);

    await click(button("Undo"));
    expect(bean.shiftReminder).toHaveBeenLastCalledWith("meds", "resume", NEXT);
    expect(when()).toBe(plain);
    expect(actions()).toBe("Skip nextStop repeating");

    await click(button("Skip next"));
    await click(chip());
    await click(chip());
    expect(when()).toMatch(/^Paused · Next .* · Weekdays/);
    expect(actions()).toBe("Resume nowStop repeating");
    await click(button("Resume now"));
    expect(bean.shiftReminder).toHaveBeenLastCalledWith("meds", "resume", NEXT);
    expect(actions()).toBe("Skip nextStop repeating");
  });

  it("a row's buttons are disabled while its call runs; other rows stay live", async () => {
    let answer!: (r: ReminderShiftResult) => void;
    bean.shiftReminder!.mockImplementation(() => new Promise((r) => { answer = r; }));
    await openPopover();
    await click(button("Skip next"));
    expect([...meds().querySelectorAll("button")].map((b) => b.disabled)).toEqual([true, true]);
    expect(meds().nextElementSibling!.querySelector("button")!.disabled).toBe(false);
    await click(button("Skip next"));
    expect(bean.shiftReminder).toHaveBeenCalledTimes(1);
    answer({ outcome: "unchanged", text: "take meds", at: list[0]!.at });
    await flush();
    expect([...meds().querySelectorAll("button")].map((b) => b.disabled)).toEqual([false, false]);
    expect(alert()).toBeUndefined();
  });

  it("each refusal and a failed call show in the error line, and the list is re-read", async () => {
    await openPopover();
    const at = list[0]!.at;
    for (const [outcome, text] of [
      ["ends", /no later time before its end date.*Stop repeating/], ["due", /about to go off/], ["moved", /next time changed/],
      ["missing", /already fired or was cancelled/],
    ] as const) {
      bean.shiftReminder!.mockResolvedValueOnce({ outcome, text: "take meds", at });
      const reads = bean.listReminders!.mock.calls.length;
      await click(button("Skip next"));
      expect(alert(), outcome).toMatch(text);
      expect(bean.listReminders!.mock.calls.length, outcome).toBe(reads + 1);
    }
    bean.shiftReminder!.mockRejectedValueOnce(new Error("offline"));
    await click(button("Skip next"));
    expect(alert()).toBe("Couldn't change that reminder.");
    expect(button("Skip next")!.disabled).toBe(false);
  });

  it("a core that can't shift keeps Stop repeating alone", async () => {
    vi.resetModules(); // capabilities are module-wide: a fresh window, attached to an older core
    bean.coreStatus!.mockResolvedValue({ kind: "remote", host: "me@box", state: "attached" });
    bean.handshake!.mockResolvedValue({ contract: 10, core: "1.0.0", platform: "linux", capabilities: [], ops: ["listReminders", "cancelReminder"] });
    const { RemindersPopover } = await import("../src/renderer/components/chat/RemindersPopover.js");
    await act(async () => { render(h(RemindersPopover, { items: list, onClose: () => {} }), root); });
    await flush();
    expect(bean.handshake).toHaveBeenCalled();
    expect([...root.querySelectorAll(".bean-seed-actions")].map((a) => a.textContent)).toEqual(["Stop repeating", "Cancel"]);
    await click(root.querySelector(".bean-reminder-cancel"));
    expect(bean.cancelReminder).toHaveBeenCalledWith("meds");
  });

  describe("an error outlives the emptied list (#1638)", () => {
    const openLast = async (): Promise<void> => {
      list = list.slice(1);
      await openHome();
      await click(chip());
    };
    const cancelLast = (): Promise<void> => click(pop()!.querySelector(".bean-reminder-cancel"));
    const alertText = (): string | null | undefined => pop()?.querySelector("[role=alert]")?.textContent;
    const missing = async (): Promise<void> => {
      await openLast();
      list = [];
      await cancelLast();
      expect(alertText()).toBe("That reminder already fired or was cancelled.");
      expect(pop()!.querySelector(".bean-reminder")).toBeNull();
      expect(chip()?.textContent).toBe("Reminders");
    };

    it.each<[string, () => void]>([
      ["Esc", () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); }],
      ["an outside click", () => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }],
      ["the chip", () => { (chip() as HTMLElement).click(); }],
    ])("already gone: the note stays until %s dismisses it, then the chip goes too", async (_name, dismiss) => {
      await missing();
      await act(async () => { dismiss(); });
      await flush();
      expect(pop()).toBeNull();
      expect(chip()).toBeNull();
    });

    it("a failed cancel with a failed re-read", async () => {
      await openLast();
      bean.cancelReminder!.mockRejectedValueOnce(new Error("offline"));
      bean.listReminders!.mockRejectedValue(new Error("offline"));
      await cancelLast();
      expect(alertText()).toBe("Couldn't cancel that reminder.");
    });

    it("a cancel that fails after a focus re-read already emptied the list", async () => {
      await openLast();
      let fail!: (e: Error) => void;
      bean.cancelReminder!.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
      bean.listReminders!.mockRejectedValue(new Error("offline"));
      await cancelLast();
      window.dispatchEvent(new Event("focus"));
      await flush();
      fail(new Error("offline"));
      await flush();
      expect(alertText()).toBe("Couldn't cancel that reminder.");
    });

    it("leaving Home closes it", async () => {
      await missing();
      await click(root.querySelector(".bean-chat-sidebar-new"));
      expect(root.querySelector(".bean-reminders-pop")).toBeNull();
      expect(root.querySelector(".bean-reminders-chip")).toBeNull();
    });

    it("a skip refused after a focus re-read already emptied the list", async () => {
      list = list.slice(0, 1); // a series: only it gets Skip next
      await openHome();
      await click(chip());
      let answer!: (r: ReminderShiftResult) => void;
      bean.shiftReminder!.mockReturnValueOnce(new Promise((r) => { answer = r; }));
      await click(pop()!.querySelector(".bean-reminder-shift"));
      list = [];
      window.dispatchEvent(new Event("focus"));
      await flush();
      answer({ outcome: "missing", text: "take meds", at: "2026-12-15T13:30:00Z" });
      await flush();
      expect(alertText()).toBe("That reminder already fired or was cancelled.");
    });
  });

  it("no chip when nothing is pending", async () => {
    list = [];
    await openHome();
    expect(bean.listReminders).toHaveBeenCalled();
    expect(chip()).toBeNull();
  });
});
