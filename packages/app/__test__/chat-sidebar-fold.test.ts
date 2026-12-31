// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatSidebar, SEARCH_DEBOUNCE_MS } from "../src/renderer/components/chat/ChatSidebar.js";

const root = document.createElement("div");
afterEach(() => { render(null, root); });

test("Earlier starts folded (the open chat still shows) and its header unfolds it", async () => {
  const old = (id: string, d: number) => ({ id, title: id, updatedAt: new Date(2020, 0, d).toISOString(), agents: [] as string[], starred: false });
  const threads = [old("jan-9", 9), old("jan-8", 8), old("jan-7", 7), old("jan-6", 6)];
  const none = new Set<string>();
  const noop = () => {};
  await act(async () => {
    render(h(ChatSidebar, { threads, synced: [], activeId: "jan-6", busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: noop, onOpen: noop, onDelete: noop, onStar: async () => {}, onRename: async () => {} }), root);
  });
  const titles = () => [...root.querySelectorAll(".bean-chat-sidebar-title")].map((e) => e.textContent);
  expect(titles()).toEqual(["jan-9", "jan-8", "jan-6"]);
  const fold = root.querySelector<HTMLButtonElement>(".bean-chat-sidebar-group--fold")!;
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { fold.click(); });
  expect(titles()).toEqual(["jan-9", "jan-8", "jan-7", "jan-6"]);
});

test("an unstar landing in folded Earlier unfolds it; one moved to Today (past retention) leaves it folded", async () => {
  const ago = (id: string, days: number, starred = false) => ({ id, title: id, updatedAt: new Date(Date.now() - days * 86_400_000).toISOString(), agents: [] as string[], starred });
  let threads = [ago("d1", 1), ago("d2", 2), ago("d3", 3), ago("d30", 30, true), ago("d200", 200, true)];
  const none = new Set<string>();
  const noop = () => {};
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced: [], activeId: "d30", busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: noop, onOpen: noop, onDelete: noop, onStar, onRename: async () => {} }), root);
  };
  // Like core's starDesktopChat: an unstar past the 90-day retention resets the timestamp to now.
  const onStar = vi.fn(async (id: string, starred: boolean) => {
    threads = threads.map((t) => (t.id !== id ? t : { ...t, starred, updatedAt: !starred && Date.now() - Date.parse(t.updatedAt) > 90 * 86_400_000 ? new Date().toISOString() : t.updatedAt }));
    draw();
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const star = (id: string) => root.querySelector<HTMLButtonElement>(`[data-row="${id}"] .bean-chat-sidebar-row-star`)!;
  const fold = () => root.querySelector<HTMLButtonElement>(".bean-chat-sidebar-group--fold")!;
  await act(async () => { star("d200").click(); });
  expect(fold().getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(star("d200"));
  // The open chat drops into Earlier: it unfolds, the row shows in its place, focus back on its ★.
  await act(async () => { star("d30").click(); });
  expect(fold().getAttribute("aria-expanded")).toBe("true");
  expect([...root.querySelectorAll(".bean-chat-sidebar-title")].map((e) => e.textContent)).toEqual(["d200", "d1", "d2", "d3", "d30"]);
  expect(document.activeElement).toBe(star("d30"));
});

test("★ stars a desktop row without opening it; a starred row sits in Starred with no ✕, and focus returns to its ★", async () => {
  const row = (id: string, starred: boolean) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred });
  let threads = [row("a", false), row("b", false), row("act", false)];
  const synced = [{ surface: "discord" as const, conversationId: "c", kind: "dm" as const, title: "DM", updatedAt: new Date().toISOString(), live: false }];
  const none = new Set<string>();
  const onOpen = vi.fn();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced, activeId: "act", busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: () => {}, onOpen, onDelete: () => {}, onStar, onRename: async () => {} }), root);
  };
  const onStar = vi.fn(async (id: string, starred: boolean) => {
    threads = threads.map((t) => (t.id === id ? { ...t, starred } : t));
    draw();
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const star = (id: string) => root.querySelector<HTMLButtonElement>(`[data-row="${id}"] .bean-chat-sidebar-row-star`);
  // Every desktop row has a ★ (the active one too); the synced row has none.
  expect(root.querySelectorAll(".bean-chat-sidebar-row-star")).toHaveLength(3);
  expect(root.querySelector('[data-row="discord:c"] .bean-chat-sidebar-row-star')).toBeNull();
  expect(star("b")!.getAttribute("aria-label")).toBe('Star "b"');
  await act(async () => { star("b")!.focus(); star("b")!.click(); });
  expect(onStar).toHaveBeenCalledWith("b", true);
  expect(onOpen).not.toHaveBeenCalled();
  const groups = () => [...root.querySelectorAll(".bean-chat-sidebar-group")].map((g) => g.firstElementChild!.textContent);
  expect(groups()).toEqual(["Starred", "Today"]);
  expect(star("b")!.getAttribute("aria-pressed")).toBe("true");
  expect(star("b")!.getAttribute("aria-label")).toBe('Unstar "b"');
  expect(star("b")!.title).toBe("Unstar chat (starred chats can't be deleted)");
  expect(root.querySelector('[data-row="b"] .bean-chat-sidebar-row-delete')).toBeNull();
  expect(root.querySelector('[data-row="a"] .bean-chat-sidebar-row-delete')).not.toBeNull();
  expect(document.activeElement).toBe(star("b"));
  expect(root.querySelector(".bean-chat-sidebar-head > span")!.textContent).toBe("All chats · 4");
  // The active chat can be starred too.
  await act(async () => { star("act")!.click(); });
  expect(onStar).toHaveBeenLastCalledWith("act", true);
  await act(async () => { star("b")!.click(); });
  expect(onStar).toHaveBeenLastCalledWith("b", false);
  expect(groups()).toEqual(["Starred", "Today"]);
  expect(document.activeElement).toBe(star("b"));
  root.remove();
});

test("✎ / F2 renames a desktop row inline: Enter or blur saves, Escape cancels (default-prevented), empty never saves", async () => {
  const row = (id: string) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred: false });
  let threads = [row("a"), row("act")];
  const synced = [{ surface: "discord" as const, conversationId: "c", kind: "dm" as const, title: "DM", updatedAt: new Date().toISOString(), live: false }];
  const none = new Set<string>();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced, activeId: "act", busy: false, working: none, unread: none, live: none, terminal: none, overlay: true, onNew: () => {}, onOpen: () => {}, onDelete: () => {}, onStar: async () => {}, onRename }), root);
  };
  const onRename = vi.fn(async (id: string, title: string) => {
    threads = threads.map((t) => (t.id === id ? { ...t, title } : t));
    draw();
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const pencil = (id: string) => root.querySelector<HTMLButtonElement>(`[data-row="${id}"] .bean-chat-sidebar-row-rename`);
  const input = () => root.querySelector<HTMLInputElement>(".bean-chat-sidebar-rename");
  const key = (el: Element, k: string): KeyboardEvent => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };
  const type = async (v: string): Promise<void> => {
    await act(async () => { input()!.value = v; input()!.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  // Desktop rows (the active one too) get ✎; the synced row doesn't.
  expect(root.querySelectorAll(".bean-chat-sidebar-row-rename")).toHaveLength(2);
  expect(root.querySelector('[data-row="discord:c"] .bean-chat-sidebar-row-rename')).toBeNull();
  // F2 on the focused row's open button: the title becomes a focused input.
  const open = root.querySelector<HTMLButtonElement>('[data-row="a"] .bean-chat-sidebar-open')!;
  open.focus();
  await act(async () => { key(open, "F2"); });
  expect(document.activeElement).toBe(input());
  expect(input()!.value).toBe("a");
  // Escape cancels and is default-prevented (the overlay's document listener leaves it open).
  await type("nope");
  let esc: KeyboardEvent | undefined;
  await act(async () => { esc = key(input()!, "Escape"); });
  expect(esc!.defaultPrevented).toBe(true);
  expect(input()).toBeNull();
  expect(onRename).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(pencil("a"));
  // Empty (whitespace) never saves.
  await act(async () => { pencil("a")!.click(); });
  await type("   ");
  await act(async () => { key(input()!, "Enter"); });
  expect(input()).toBeNull();
  expect(onRename).not.toHaveBeenCalled();
  // Enter saves the trimmed title once (no second save from the input's blur); focus returns to ✎.
  await act(async () => { pencil("act")!.click(); });
  await type("  Renamed  ");
  await act(async () => { key(input()!, "Enter"); });
  expect(onRename).toHaveBeenCalledTimes(1);
  expect(onRename).toHaveBeenCalledWith("act", "Renamed");
  expect(root.querySelector('[data-row="act"] .bean-chat-sidebar-title')!.textContent).toBe("Renamed");
  expect(document.activeElement).toBe(pencil("act"));
  // Blur saves too; a list update mid-edit keeps the draft.
  await act(async () => { pencil("a")!.click(); });
  await type("Blurred");
  await act(async () => { threads = [...threads]; draw(); });
  expect(input()!.value).toBe("Blurred");
  await act(async () => { input()!.blur(); });
  expect(onRename).toHaveBeenLastCalledWith("a", "Blurred");
  expect(onRename).toHaveBeenCalledTimes(2);
  root.remove();
});

test("starred groups: Group menu → New group…, join, fold (persisted, active row kept), F2 rename moves the fold", async () => {
  localStorage.clear();
  const row = (id: string, groupName: string | null = null) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred: true, groupName });
  let threads = [row("a"), row("b"), row("act")];
  const none = new Set<string>();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced: [], activeId: "act", busy: false, working: none, unread: none, live: none, terminal: none, overlay: true, onNew: () => {}, onOpen: () => {}, onDelete: () => {}, onStar: async () => {}, onRename: async () => {}, onGroup, onRenameGroup }), root);
  };
  const onGroup = vi.fn(async (ids: string[], name: string | null) => {
    threads = threads.map((t) => (ids.includes(t.id) ? { ...t, groupName: name } : t));
    draw();
  });
  const onRenameGroup = vi.fn(async (from: string, to: string) => {
    threads = threads.map((t) => (t.groupName === from ? { ...t, groupName: to } : t));
    draw();
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const select = (id: string) => root.querySelector<HTMLSelectElement>(`[data-row="${id}"] .bean-chat-sidebar-row-group`)!;
  const pick = async (id: string, value: string): Promise<void> => {
    await act(async () => { select(id).value = value; select(id).dispatchEvent(new Event("change", { bubbles: true })); });
  };
  const input = () => root.querySelector<HTMLInputElement>(".bean-chat-sidebar-rename");
  const key = (el: Element, k: string): KeyboardEvent => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };
  const type = async (v: string): Promise<void> => {
    await act(async () => { input()!.value = v; input()!.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const header = (name: string) => [...root.querySelectorAll<HTMLElement>("[data-section]")].find((el) => el.dataset.section === `group:${name}`);
  const titles = () => [...root.querySelectorAll(".bean-chat-sidebar-title")].map((e) => e.textContent);
  expect(select("a").getAttribute("aria-label")).toBe('Group "a"');
  // New group… opens a focused name input; Escape cancels (default-prevented), back to the control.
  await pick("a", "\n");
  expect(document.activeElement).toBe(input());
  let esc: KeyboardEvent | undefined;
  await act(async () => { esc = key(input()!, "Escape"); });
  expect(esc!.defaultPrevented).toBe(true);
  expect(onGroup).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(select("a"));
  // A name + Enter creates the group holding the row; focus returns to its Group control.
  await pick("a", "\n");
  await type("  Earlier ");
  await act(async () => { key(input()!, "Enter"); });
  expect(onGroup).toHaveBeenCalledWith(["a"], "Earlier");
  expect(header("Earlier")!.textContent).toContain("1");
  expect(document.activeElement).toBe(select("a"));
  // A second row (the active one) joins from the menu.
  expect([...select("act").options].map((o) => o.textContent)).toEqual(["No group", "Earlier", "New group…"]);
  await pick("act", "Earlier");
  expect(onGroup).toHaveBeenLastCalledWith(["act"], "Earlier");
  // Fold: the active row stays visible, the count stays, the fold persists.
  await act(async () => { header("Earlier")!.click(); });
  expect(header("Earlier")!.getAttribute("aria-expanded")).toBe("false");
  expect(header("Earlier")!.textContent).toContain("2");
  expect(titles()).toEqual(["b", "act"]);
  expect(JSON.parse(localStorage.getItem("bean.chat.foldedGroups")!)).toEqual(["Earlier"]);
  // Moving the active row away from b: b's control → Earlier, folded away → focus lands on the header.
  await pick("b", "Earlier");
  expect(document.activeElement).toBe(header("Earlier"));
  // F2 renames the group: members and fold move with it.
  await act(async () => { key(header("Earlier")!, "F2"); });
  expect(document.activeElement).toBe(input());
  await type("Today");
  await act(async () => { key(input()!, "Enter"); });
  expect(onRenameGroup).toHaveBeenCalledWith("Earlier", "Today");
  expect(header("Today")!.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(header("Today"));
  expect(JSON.parse(localStorage.getItem("bean.chat.foldedGroups")!)).toEqual(["Today"]);
  // A remount reads the fold back; Remove from group on the last members makes the group vanish.
  render(null, root);
  await act(async () => { draw(); });
  expect(header("Today")!.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { header("Today")!.click(); });
  for (const id of ["a", "b", "act"]) await pick(id, "");
  expect(header("Today")).toBeUndefined();
  expect(onGroup).toHaveBeenLastCalledWith(["act"], null);
  root.remove();
});

test("drag a starred row onto a group header (move) or Starred (ungroup); only starred rows drag, highlights always clear", async () => {
  localStorage.clear();
  localStorage.setItem("bean.chat.foldedGroups", JSON.stringify(["Work"]));
  const row = (id: string, starred: boolean, groupName: string | null = null) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred, groupName });
  let threads = [row("a", true), row("b", true, "Work"), row("c", true, "Home"), row("plain", false)];
  const none = new Set<string>();
  const onOpen = vi.fn();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced: [], activeId: undefined, busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: () => {}, onOpen, onDelete: () => {}, onStar: async () => {}, onRename: async () => {}, onGroup, onRenameGroup: async () => {} }), root);
  };
  const onGroup = vi.fn(async (ids: string[], name: string | null) => {
    threads = threads.map((t) => (ids.includes(t.id) ? { ...t, groupName: name } : t));
    draw();
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  // jsdom has no DragEvent/DataTransfer: a plain event carrying a minimal store.
  const store = new Map<string, string>();
  const transfer = { get types() { return [...store.keys()]; }, setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? "", effectAllowed: "", dropEffect: "" };
  const fire = (el: Element, type: string): Event => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: transfer });
    el.dispatchEvent(e);
    return e;
  };
  const rowEl = (id: string) => root.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
  const header = (key: string) => root.querySelector<HTMLElement>(`[data-section="${key}"]`)!;
  const lit = () => [...root.querySelectorAll<HTMLElement>(".bean-chat-sidebar-group--drop")].map((el) => el.dataset.section);
  expect(rowEl("a").draggable).toBe(true);
  expect(rowEl("plain").draggable).toBe(false);
  // dragstart sets only the custom type.
  await act(async () => { fire(rowEl("a"), "dragstart"); });
  expect(transfer.types).toEqual(["application/x-bean-chat"]);
  expect(transfer.effectAllowed).toBe("move");
  // A date section refuses it; a group header takes it and lights up.
  let over!: Event;
  await act(async () => { over = fire(header("date:Today"), "dragover"); });
  expect(over.defaultPrevented).toBe(false);
  await act(async () => { over = fire(header("group:Work"), "dragover"); });
  expect(over.defaultPrevented).toBe(true);
  expect(lit()).toEqual(["group:Work"]);
  // Drop moves it; the folded header stays folded and the highlight is gone.
  await act(async () => { fire(header("group:Work"), "drop"); });
  expect(onGroup).toHaveBeenLastCalledWith(["a"], "Work");
  expect(header("group:Work").getAttribute("aria-expanded")).toBe("false");
  expect(lit()).toEqual([]);
  // Dropping on the row's own group is a no-op; onto Starred ungroups.
  store.clear();
  await act(async () => { fire(rowEl("c"), "dragstart"); fire(header("group:Home"), "dragover"); fire(header("group:Home"), "drop"); });
  expect(onGroup).toHaveBeenCalledTimes(1);
  await act(async () => { fire(header("starred"), "dragover"); });
  expect(lit()).toEqual(["starred"]);
  await act(async () => { fire(header("starred"), "drop"); });
  expect(onGroup).toHaveBeenLastCalledWith(["c"], null);
  // A drag without the custom type (text, files) is refused everywhere.
  store.clear();
  store.set("text/plain", "hi");
  await act(async () => { over = fire(header("starred"), "dragover"); });
  expect(over.defaultPrevented).toBe(false);
  // A cancelled drag (the row remounted, so only the document hears dragend) leaves no highlight.
  store.clear();
  await act(async () => { fire(rowEl("c"), "dragstart"); fire(header("starred"), "dragover"); threads = [...threads]; draw(); });
  expect(lit()).toEqual(["starred"]);
  await act(async () => { document.dispatchEvent(new Event("dragend")); });
  expect(lit()).toEqual([]);
  // Lost terminal events: the highlight times out on its own.
  vi.useFakeTimers();
  try {
    await act(async () => { fire(header("group:Work"), "dragover"); });
    expect(lit()).toEqual(["group:Work"]);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(lit()).toEqual([]);
  } finally { vi.useRealTimers(); }
  // Rows still open after a drag; a row whose rename is open doesn't drag.
  await act(async () => { rowEl("plain").querySelector<HTMLButtonElement>(".bean-chat-sidebar-open")!.click(); });
  expect(onOpen).toHaveBeenCalledWith("plain");
  await act(async () => { rowEl("c").querySelector<HTMLButtonElement>(".bean-chat-sidebar-row-rename")!.click(); });
  expect(rowEl("c").draggable).toBe(false);
  root.remove();
});

test("drag a starred row beside another (its place, in its group or another) and a group header beside a group; both orders persist", async () => {
  localStorage.clear();
  const row = (id: string, min: number, groupName: string | null = null) => ({ id, title: id, updatedAt: new Date(Date.now() - min * 60_000).toISOString(), agents: [] as string[], starred: true, groupName });
  let threads = [row("a", 1), row("b", 2), row("c", 3), row("w1", 4, "Work"), row("w2", 5, "Work"), row("h", 6, "Home")];
  let fail = false;
  let gate: Promise<void> | undefined;
  const none = new Set<string>();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced: [], activeId: undefined, busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: () => {}, onOpen: () => {}, onDelete: () => {}, onStar, onRename: async () => {}, onGroup, onRenameGroup }), root);
  };
  const onStar = async (id: string, starred: boolean): Promise<void> => {
    threads = threads.map((t) => (t.id === id ? { ...t, starred, groupName: starred ? t.groupName : null } : t));
    draw();
  };
  const onRenameGroup = async (from: string, to: string): Promise<void> => {
    threads = threads.map((t) => (t.groupName === from ? { ...t, groupName: to } : t));
    draw();
  };
  const onGroup = vi.fn(async (ids: string[], name: string | null) => {
    if (fail) return "nope";
    await gate;
    threads = threads.map((t) => (ids.includes(t.id) ? { ...t, groupName: name } : t));
    draw();
    return undefined;
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const store = new Map<string, string>();
  const transfer = { get types() { return [...store.keys()]; }, setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? "", effectAllowed: "", dropEffect: "" };
  const rowEl = (id: string) => root.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
  const header = (name: string) => root.querySelector<HTMLElement>(`[data-section="group:${name}"]`)!;
  // Drags `from` onto `to`'s upper or lower half (jsdom has no layout: `box` gets a 0–10 rect).
  const drag = async (from: Element, to: Element, after: boolean, box = to): Promise<string[]> => {
    store.clear();
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({ top: 0, height: 10 } as DOMRect);
    const fire = (el: Element, type: string): void => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "dataTransfer", { value: transfer });
      Object.defineProperty(e, "clientY", { value: after ? 9 : 1 });
      el.dispatchEvent(e);
    };
    await act(async () => { fire(from, "dragstart"); fire(to, "dragover"); });
    const line = [...root.querySelectorAll('[class*="bean-chat-sidebar-drop--"]')].map((el) => /drop--(\w+)/.exec(el.className)![1]!);
    await act(async () => { fire(to, "drop"); });
    expect(root.querySelector('[class*="bean-chat-sidebar-drop--"]')).toBeNull();
    return line;
  };
  const shown = () => [...root.querySelectorAll<HTMLElement>("[data-section], [data-row]")].map((el) => el.dataset.section ?? el.dataset.row);
  expect(shown()).toEqual(["starred", "a", "b", "c", "group:Home", "h", "group:Work", "w1", "w2"]);
  // Within a section: no regroup, just the place.
  expect(await drag(rowEl("a"), rowEl("c"), true)).toEqual(["after"]);
  expect(onGroup).not.toHaveBeenCalled();
  expect(shown().slice(0, 4)).toEqual(["starred", "b", "c", "a"]);
  // Into a group at a place; a failed move changes nothing.
  fail = true;
  await drag(rowEl("a"), rowEl("w2"), false);
  expect(shown().slice(0, 4)).toEqual(["starred", "b", "c", "a"]);
  fail = false;
  expect(await drag(rowEl("a"), rowEl("w2"), false)).toEqual(["before"]);
  expect(onGroup).toHaveBeenLastCalledWith(["a"], "Work");
  expect(shown()).toEqual(["starred", "b", "c", "group:Home", "h", "group:Work", "w1", "a", "w2"]);
  // A group header drags the whole group; it isn't a chat, so no chat moves.
  expect(await drag(header("Work"), header("Home"), false, header("Home").parentElement!)).toEqual(["before"]);
  expect(onGroup).toHaveBeenCalledTimes(2);
  expect(shown()).toEqual(["starred", "b", "c", "group:Work", "w1", "a", "w2", "group:Home", "h"]);
  // A new reply doesn't lift a pinned chat, and both orders outlive the sidebar.
  threads = threads.map((t) => (t.id === "w2" ? { ...t, updatedAt: new Date().toISOString() } : t));
  await act(async () => { render(null, root); });
  await act(async () => { draw(); });
  expect(shown()).toEqual(["starred", "b", "c", "group:Work", "w1", "a", "w2", "group:Home", "h"]);
  // Another drop while a move is on its way: both hold.
  let release!: () => void;
  gate = new Promise((r) => { release = r; });
  await drag(rowEl("c"), rowEl("a"), true);
  await drag(rowEl("w2"), rowEl("w1"), false);
  await act(async () => { release(); await gate; });
  gate = undefined;
  expect(shown()).toEqual(["starred", "b", "group:Work", "w2", "w1", "a", "c", "group:Home", "h"]);
  // Grouping a selection keeps the place of a chat already in that group; the newcomer goes on top.
  const pick = (id: string) => rowEl(id).querySelector(".bean-chat-sidebar-open")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
  await act(async () => { pick("a"); pick("h"); });
  const name = () => root.querySelector<HTMLInputElement>('.bean-chat-sidebar-bar input[aria-label="Group name"]')!;
  await act(async () => { name().value = "Work"; name().dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { root.querySelector<HTMLButtonElement>('.bean-chat-sidebar-bar button[type="submit"]')!.click(); });
  expect(shown()).toEqual(["starred", "b", "group:Work", "h", "w2", "w1", "a", "c"]);
  // Unstarred and starred again, "c" is out of Work and back at its old place in Starred, below "b".
  const star = () => rowEl("c").querySelector<HTMLButtonElement>(".bean-chat-sidebar-row-star")!;
  await act(async () => { star().click(); });
  await act(async () => { star().click(); });
  expect(shown()).toEqual(["starred", "b", "c", "group:Work", "h", "w2", "w1", "a"]);
  // Merging a pinned group into another: its chats list by time there.
  await act(async () => { await onGroup(["b"], "Home"); });
  await act(async () => { header("Work").dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true })); });
  const rename = () => root.querySelector<HTMLInputElement>(".bean-chat-sidebar-set .bean-chat-sidebar-rename")!;
  await act(async () => { rename().value = "Home"; rename().dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { rename().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(shown()).toEqual(["starred", "c", "group:Home", "w2", "a", "b", "w1", "h"]);
  localStorage.clear();
  root.remove();
});

test("⌘-click groups several chats by id: survives reorders and folds, drops vanished rows, keyboard Escape, 100 cap, failure keeps the selection", async () => {
  localStorage.clear();
  const row = (id: string, starred: boolean, groupName: string | null = null, d = 0) => ({ id, title: id, updatedAt: new Date(Date.now() - d * 1000).toISOString(), agents: [] as string[], starred, groupName });
  let threads = [row("a", false, null, 1), row("b", true, null, 2), row("c", false, null, 3), row("w", true, "Work", 4)];
  const synced = [{ surface: "discord" as const, conversationId: "s", kind: "dm" as const, title: "DM", updatedAt: new Date().toISOString(), live: false }];
  const none = new Set<string>();
  let fail: string | undefined;
  const onOpen = vi.fn();
  const draw = (): void => {
    render(h(ChatSidebar, { threads, synced, activeId: "a", busy: false, working: none, unread: none, live: none, terminal: none, overlay: true, onNew: () => {}, onOpen, onDelete: () => {}, onStar: async () => {}, onRename: async () => {}, onGroup, onRenameGroup: async () => {} }), root);
  };
  const onGroup = vi.fn(async (ids: string[], name: string | null): Promise<string | undefined> => {
    if (fail) return fail;
    threads = threads.map((t) => (ids.includes(t.id) ? { ...t, starred: true, groupName: name } : t));
    draw();
    return undefined;
  });
  document.body.appendChild(root);
  await act(async () => { draw(); });
  const q = <T extends Element>(sel: string) => root.querySelector<T>(sel);
  const open = (id: string) => q<HTMLButtonElement>(`[data-row="${id}"] .bean-chat-sidebar-open`)!;
  const pick = (el: Element): boolean => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
  const picked = (id: string): boolean => q(`[data-row="${id}"]`)!.classList.contains("bean-chat-sidebar-row--selected");
  const key = (el: Element, k: string): KeyboardEvent => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };
  // No Select button, no checkboxes: nothing selected, New chat shows.
  expect(q(".bean-chat-sidebar-select")).toBeNull();
  expect(q(".bean-chat-sidebar-bar")).toBeNull();
  await act(async () => { pick(open("a")); pick(open("c")); pick(open("b")); });
  // The bar takes New chat's place; rows keep their controls; nothing opened; no checkboxes.
  expect(q(".bean-chat-sidebar-new")).toBeNull();
  expect(root.querySelectorAll("input[type=checkbox]")).toHaveLength(0);
  expect(root.querySelectorAll(".bean-chat-sidebar-row-star")).toHaveLength(4);
  expect(onOpen).not.toHaveBeenCalled();
  expect(open("b").getAttribute("aria-pressed")).toBe("true");
  expect(open("w").getAttribute("aria-pressed")).toBe("false");
  const groupBtn = () => q<HTMLButtonElement>('.bean-chat-sidebar-bar button[type="submit"]')!;
  const nameInput = () => q<HTMLInputElement>('.bean-chat-sidebar-bar input[aria-label="Group name"]')!;
  const count = () => q(".bean-chat-sidebar-bar-count")!.textContent;
  expect(count()).toBe("3 selected");
  expect(groupBtn().disabled).toBe(true); // no name yet
  expect(groupBtn().textContent).toBe("Create group");
  // ⌘-click again unpicks.
  await act(async () => { pick(open("b")); });
  expect(count()).toBe("2 selected");
  await act(async () => { pick(open("b")); });
  // A save ack reorders the list; folding Work and back keeps the selection; "b" is deleted meanwhile.
  await act(async () => { threads = [threads[2]!, threads[0]!, threads[3]!]; draw(); });
  await act(async () => { q<HTMLButtonElement>('[data-section="group:Work"]')!.click(); });
  await act(async () => { q<HTMLButtonElement>('[data-section="group:Work"]')!.click(); });
  expect(count()).toBe("2 selected");
  expect(picked("a") && picked("c") && !picked("w")).toBe(true);
  // An existing group's name reads "Add to group".
  await act(async () => { nameInput().value = "Work"; nameInput().dispatchEvent(new Event("input", { bubbles: true })); });
  expect(groupBtn().textContent).toBe("Add to group");
  // The bar has no Cancel button: Escape (below) is the way out.
  await act(async () => { nameInput().focus(); nameInput().value = "  Big   Project "; nameInput().dispatchEvent(new Event("input", { bubbles: true })); });
  expect(root.querySelectorAll(".bean-chat-sidebar-bar button")).toHaveLength(1);
  let esc!: KeyboardEvent;
  // A failure keeps the selection and the name, with the error shown.
  fail = "disk full";
  await act(async () => { groupBtn().click(); });
  expect(onGroup).toHaveBeenLastCalledWith(["a", "c"], "Big Project");
  expect(q('.bean-chat-sidebar-bar [role="alert"]')!.textContent).toBe("Couldn't group those chats: disk full");
  expect(count()).toBe("2 selected");
  expect(nameInput().value).toBe("  Big   Project ");
  // Success: stars + groups, the bar goes, the new group is unfolded and its header focused.
  fail = undefined;
  await act(async () => { groupBtn().click(); });
  expect(q(".bean-chat-sidebar-bar")).toBeNull();
  expect(threads.filter((t) => t.groupName === "Big Project").map((t) => t.id).sort()).toEqual(["a", "c"]);
  expect(document.activeElement).toBe(q('[data-section="group:Big Project"]'));
  expect(q('[data-section="group:Big Project"]')!.getAttribute("aria-expanded")).toBe("true");
  // Escape on a row drops the selection with nothing changed (default-prevented: overlay stays).
  onGroup.mockClear();
  await act(async () => { pick(open("w")); });
  await act(async () => { open("w").focus(); esc = key(open("w"), "Escape"); });
  expect(esc.defaultPrevented).toBe(true);
  expect(q(".bean-chat-sidebar-bar")).toBeNull();
  expect(document.activeElement).toBe(open("w"));
  // Escape in the name input, likewise — focus moves to New chat, which replaces the bar; the next
  // selection starts empty.
  await act(async () => { pick(open("w")); });
  await act(async () => { nameInput().focus(); nameInput().value = "X"; nameInput().dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { esc = key(nameInput(), "Escape"); });
  expect(esc.defaultPrevented).toBe(true);
  expect(q(".bean-chat-sidebar-bar")).toBeNull();
  expect(document.activeElement).toBe(q(".bean-chat-sidebar-new"));
  await act(async () => { pick(open("w")); });
  // The open chat ("a") joins a selection started elsewhere; ⌘-click takes it out.
  expect(count()).toBe("2 selected");
  expect(picked("a") && picked("w")).toBe(true);
  await act(async () => { pick(open("a")); });
  expect(count()).toBe("1 selected");
  expect(picked("a")).toBe(false);
  expect(nameInput().value).toBe("");
  // A plain click drops the selection and opens the chat as usual.
  await act(async () => { open("w").click(); });
  expect(q(".bean-chat-sidebar-bar")).toBeNull();
  expect(onOpen).toHaveBeenCalledWith("w");
  expect(onGroup).not.toHaveBeenCalled();
  // More than 100 selected is refused with a message, no call.
  await act(async () => { threads = Array.from({ length: 101 }, (_, i) => row(`t${i}`, false)); draw(); });
  await act(async () => { root.querySelectorAll<HTMLButtonElement>("[data-row^=t] .bean-chat-sidebar-open").forEach((b) => pick(b)); });
  expect(count()).toBe("101 selected");
  await act(async () => { nameInput().value = "X"; nameInput().dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { groupBtn().click(); });
  expect(onGroup).not.toHaveBeenCalled();
  expect(q('.bean-chat-sidebar-bar [role="alert"]')!.textContent).toBe("Group at most 100 chats at a time.");
  root.remove();
});

test("search filters every listed chat (title, starred group, synced chip), opens folds while typing, Escape clears", async () => {
  const day = (d: number) => new Date(2020, 0, d).toISOString();
  const threads = [
    { id: "a", title: "Deploy notes", updatedAt: day(9), agents: [] as string[], starred: true, groupName: "Work" },
    { id: "b", title: "Lunch", updatedAt: day(8), agents: [] as string[], starred: true, groupName: "Work" },
    { id: "c", title: "Old deploy", updatedAt: day(1), agents: [] as string[], starred: false, groupName: null },
    { id: "d", title: "Recipes", updatedAt: day(2), agents: [] as string[], starred: false, groupName: null },
  ];
  const synced = [{ surface: "discord" as const, conversationId: "x", kind: "channel" as const, title: "deploys", updatedAt: day(3), live: false, resumable: false, archived: false }];
  const none = new Set<string>();
  const noop = () => {};
  localStorage.setItem("bean.chat.foldedGroups", JSON.stringify(["Work"]));
  await act(async () => {
    render(h(ChatSidebar, { threads, synced, activeId: undefined, busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, homeActive: false, onNew: noop, onOpen: noop, onDelete: noop, onStar: async () => {}, onRename: async () => {}, onGroup: async () => undefined, onRenameGroup: async () => {} }), root);
  });
  const titles = () => [...root.querySelectorAll(".bean-chat-sidebar-title")].map((e) => e.textContent);
  const input = root.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  const type = async (v: string) => { await act(async () => { input.value = v; input.dispatchEvent(new Event("input", { bubbles: true })); }); };
  // Work is folded and Earlier (past the two latest days) starts folded: their rows don't show.
  expect(titles()).toEqual(["#deploys", "Recipes"]);
  // A query opens the folds it hits, in every section — starred, dated and synced.
  await type(" DEPLOY ");
  expect(titles()).toEqual(["Deploy notes", "#deploys", "Old deploy"]);
  const fold = root.querySelector<HTMLButtonElement>(".bean-chat-sidebar-group--fold")!;
  expect(fold.disabled).toBe(true);
  // A group's name hits all its members.
  await type("work");
  expect(titles()).toEqual(["Deploy notes", "Lunch"]);
  await type("zzz");
  expect(root.querySelector(".bean-chat-sidebar-empty")!.textContent).toBe('No chats match "zzz".');
  // Escape clears (default-prevented); the stored folds come back.
  const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(esc); });
  expect(esc.defaultPrevented).toBe(true);
  expect(input.value).toBe("");
  expect(titles()).toEqual(["#deploys", "Recipes"]);
  expect(JSON.parse(localStorage.getItem("bean.chat.foldedGroups")!)).toEqual(["Work"]);
  localStorage.removeItem("bean.chat.foldedGroups");
});

test("message hits join title matches after a pause with an excerpt (Home too); a hit opens with find, a stale reply is dropped (#1352)", async () => {
  const day = new Date().toISOString();
  const threads = [
    { id: "home", title: "Bean", updatedAt: day, agents: [] as string[], starred: false, groupName: null, home: true as const },
    { id: "a", title: "Water filters", updatedAt: day, agents: [] as string[], starred: false, groupName: null },
    { id: "b", title: "Kitchen help", updatedAt: day, agents: [] as string[], starred: false, groupName: null },
  ];
  const none = new Set<string>();
  const noop = () => {};
  const onOpen = vi.fn();
  const replies: Record<string, Array<{ id: string; excerpt: string }>> = {
    filter: [{ id: "b", excerpt: "…the AquaPure filter" }, { id: "home", excerpt: "Filter stock is low" }],
    zzz: [{ id: "b", excerpt: "late zzz" }],
  };
  let releaseStale: () => void = noop;
  const onSearch = vi.fn((q: string) => (q === "zzz" ? new Promise<Array<{ id: string; excerpt: string }>>((r) => { releaseStale = () => r(replies.zzz!); }) : Promise.resolve(replies[q] ?? [])));
  await act(async () => {
    render(h(ChatSidebar, { threads, synced: [], activeId: "a", busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, homeActive: false, onNew: noop, onOpen, onSearch, onDelete: noop, onStar: async () => {}, onRename: async () => {}, onGroup: async () => undefined, onRenameGroup: async () => {} }), root);
  });
  const titles = () => [...root.querySelectorAll(".bean-chat-sidebar-list .bean-chat-sidebar-title")].map((e) => e.textContent);
  const excerpts = () => [...root.querySelectorAll(".bean-chat-sidebar-excerpt")].map((e) => e.textContent);
  const input = root.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;
  const type = async (v: string) => { await act(async () => { input.value = v; input.dispatchEvent(new Event("input", { bubbles: true })); }); };
  const pause = async () => { await act(async () => { await new Promise((r) => setTimeout(r, SEARCH_DEBOUNCE_MS + 20)); }); };
  await type("filter");
  expect(titles()).toEqual(["Water filters"]); // the title match is instant
  expect(onSearch).not.toHaveBeenCalled();
  await pause();
  expect(onSearch).toHaveBeenCalledWith("filter");
  expect(titles()).toEqual(["Water filters", "Kitchen help"]);
  expect(excerpts()).toEqual(["Filter stock is low", "…the AquaPure filter"]);
  // A hit opens with the query for the find bar — the shown chat too; a title-only match doesn't.
  await act(async () => { root.querySelector<HTMLButtonElement>('[data-row="b"] .bean-chat-sidebar-open')!.click(); });
  await act(async () => { root.querySelector<HTMLButtonElement>(".bean-chat-sidebar-home .bean-chat-sidebar-open")!.click(); });
  await act(async () => { root.querySelector<HTMLButtonElement>('[data-row="a"] .bean-chat-sidebar-open')!.click(); });
  expect(onOpen.mock.calls).toEqual([["b", "filter"], ["home", "filter"]]);
  // A reply for an older query never lands on a newer one.
  await type("zzz");
  await pause();
  await type("nothing");
  await act(async () => { releaseStale(); });
  expect(excerpts()).toEqual([]);
  await pause();
  expect(titles()).toEqual([]);
});

test("a chat whose latest card waits on you shows the Awaiting your OK ring, under the spinner (#1402)", async () => {
  const row = (id: string) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred: false });
  const none = new Set<string>();
  const noop = () => {};
  await act(async () => {
    render(h(ChatSidebar, {
      threads: [row("waits"), row("both"), row("idle"), { ...row("plan"), activity: { working: false, live: false, awaiting: true, plan: "paused" } }], synced: [], activeId: "idle", busy: false,
      working: new Set(["both"]), unread: new Set(["waits"]), awaiting: new Set(["waits", "both", "plan"]), live: none, terminal: none,
      overlay: false, onNew: noop, onOpen: noop, onDelete: noop, onStar: async () => {}, onRename: async () => {},
    }), root);
  });
  const line = (id: string) => [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes(id))!;
  expect(line("waits").querySelector('[aria-label="Awaiting your OK"]')).not.toBeNull();
  expect(line("plan").querySelector('[aria-label="Plan paused — waiting for you"]')).not.toBeNull(); // (#1948)
  expect(line("waits").querySelector(".bean-chat-sidebar-dot")).toBeNull(); // the ring, not the unread dot
  expect(line("both").querySelector(".bean-chat-sidebar-spinner")).not.toBeNull();
  expect(line("both").querySelector(".bean-chat-sidebar-awaiting")).toBeNull();
  expect(line("idle").querySelector(".bean-chat-sidebar-awaiting, .bean-chat-sidebar-dot, .bean-chat-sidebar-spinner")).toBeNull();
});

test("deleting a chat with a work asks first and says the work stays (#1792); one without just goes", async () => {
  const row = (id: string, work?: true) => ({ id, title: id, updatedAt: new Date().toISOString(), agents: [] as string[], starred: false, groupName: null, ...(work ? { work } : {}) });
  const none = new Set<string>();
  const onDelete = vi.fn();
  const ask = vi.fn(() => false);
  vi.stubGlobal("confirm", ask);
  await act(async () => {
    render(h(ChatSidebar, { threads: [row("plain"), row("worked", true)], synced: [], activeId: undefined, busy: false, working: none, unread: none, live: none, terminal: none, overlay: false, onNew: () => {}, onOpen: () => {}, onDelete, onStar: async () => {}, onRename: async () => {} }), root);
  });
  const remove = (id: string) => act(async () => { root.querySelector<HTMLButtonElement>(`[data-row="${id}"] .bean-chat-sidebar-row-delete`)!.click(); });
  await remove("plain");
  await remove("worked");
  expect(ask.mock.calls).toEqual([["Delete this chat? Its work stays in the Dashboard."]]);
  ask.mockReturnValue(true);
  await remove("worked");
  expect(onDelete.mock.calls).toEqual([["plain"], ["worked"]]);
  vi.unstubAllGlobals();
});
