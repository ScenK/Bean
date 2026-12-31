// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render, type ComponentType } from "preact";
import { act } from "preact/test-utils";

// #1533: Persona, Settings and note images never hang, fake an empty answer or overwrite the core when
// a read fails, the core is unknown yet, or it doesn't run an op. Generic, offline fixtures only.

const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const ipcError = (m: string): Error => new Error(`Error invoking remote method 'x': Error: ${m}`);
const button = (root: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);

/** `window.bean` from a table of answers: a function is called, anything else is resolved. */
const stub = (answers: Record<string, unknown>): Record<string, unknown> => {
  (window as unknown as { bean: unknown }).bean = new Proxy({}, {
    get: (_t, key: string) => {
      const a = answers[key];
      if (typeof a === "function") return a;
      if (key.startsWith("on")) return () => () => {};
      return async () => a;
    },
  });
  return answers;
};
const mount = async (C: ComponentType): Promise<HTMLElement> => {
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(C, null), root));
  await flush();
  return root;
};
beforeEach(() => { vi.resetModules(); });
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

const local = { coreStatus: { kind: "local" }, handshake: { contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] }, getAppInfo: { version: "1.0.0" } };
const persona = { name: "Pip", tags: ["Warm"] };

describe("PersonaPanel", () => {
  it("shows the persona when the memory read fails, with the reason and Retry", async () => {
    let fail = true;
    stub({ ...local, getPersona: persona, listMemories: async () => { if (fail) throw ipcError("db locked"); return []; } });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    expect(root.querySelector(".bean-persona-name")!.textContent).toBe("Pip");
    expect(root.querySelector(".bean-read-failed")!.textContent).toContain("db locked");
    fail = false;
    await act(async () => { button(root, "Retry")!.click(); });
    await flush();
    expect(root.querySelector(".bean-read-failed")).toBeNull();
    expect(root.querySelector(".bean-memory-search")).not.toBeNull();
  });

  it("a cold start (status not in yet) shows neither the local-only controls nor the read-only notice", async () => {
    stub({ ...local, coreStatus: () => new Promise(() => {}), getPersona: persona, listMemories: [] });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    expect(root.querySelector(".bean-persona-name")!.textContent).toBe("Pip");
    expect(button(root, "Edit")).toBeUndefined();
    expect(root.querySelector(".bean-memory-search")).toBeNull();
    expect(root.textContent).not.toContain("core's machine");
  });

  it("a remote core without the memory ops keeps #1529's read-only notice", async () => {
    stub({ ...local, coreStatus: { kind: "remote", host: "me@box", state: "attached" }, getPersona: persona });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    expect(root.textContent).toContain("The persona and memories can be edited only on the core's machine.");
    expect(root.querySelector(".bean-memory-search")).toBeNull();
    await act(async () => { button(root, "Recent")!.click(); });
    await flush();
    expect(root.querySelector(".bean-memory-empty")!.textContent).toMatch(/remote cores|About/);
  });

  it("Recent lists the last days' facts the owner may see; Forget removes one everywhere, or says why not (#1796)", async () => {
    const createdAt = new Date().toISOString();
    let stored = [{ id: "a", text: "Likes tea", createdAt }, { id: "b", text: "Mine", subjectId: "me", createdAt }, { id: "c", text: "Kim's", subjectId: "kim", createdAt }];
    let owners = true;
    let fail = true;
    stub({
      ...local, getPersona: persona, listMemories: async () => [...stored], listProjects: [],
      memoryOwnerIds: async () => { if (!owners) throw ipcError("no owner"); return ["me"]; },
      deleteMemories: async (ids: string[]) => { if (fail) throw ipcError("db locked"); const n = stored.length; stored = stored.filter((m) => !ids.includes(m.id)); return n - stored.length; },
    });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    const press = async (text: string): Promise<void> => { await act(async () => { button(root, text)!.click(); }); await flush(); };
    const rows = (): (string | undefined)[] => [...root.querySelectorAll<HTMLElement>(".bean-dash-remembered-row")].map((r) => r.dataset.memoryId);
    await press("Recent");
    expect(root.querySelector(".bean-persona-day h2")!.textContent).toBe("Today");
    expect(rows()).toEqual(["a", "b"]);
    await press("Forget");
    expect(root.querySelector("[role=alert]")!.textContent).toBe("Couldn't forget: db locked");
    expect(rows()).toEqual(["a", "b"]);
    fail = false;
    await press("Forget");
    expect(root.querySelector("[role=alert]")).toBeNull();
    expect(rows()).toEqual(["b"]);
    expect(root.querySelector(".bean-memory-forgot-line")!.textContent).toBe('Forgot "Likes tea"');
    await press("Persona");
    expect(root.querySelector('[data-memory-id="a"]')).toBeNull();
    expect(root.querySelector(".bean-memory-forgot-line")!.textContent).toBe('Forgot "Likes tea"'); // one line, both views
    owners = false; // which ones are the owner's isn't known: said, never a shorter list
    await press("Recent");
    expect(rows()).toEqual([]);
    expect(root.querySelector(".bean-read-failed")!.textContent).toContain("which memories are yours");
  });

  describe("undoing a forget (#1846)", () => {
    const full = {
      id: "a", text: "Prefers paperbacks", createdAt: "2026-01-01T00:00:00Z", category: "Books", sourceId: "discord:1", sourceTitle: "#book-club",
      context: "reading list", subjectId: "me", kind: "decision", expiresAt: "2099-01-01T00:00:00Z", evidence: "Sam: paperbacks",
    };
    type Row = { id: string; text: string; createdAt: string; sourceId?: string; sourceTitle?: string };
    const second: Row = { id: "b", text: "Meets on Mondays", createdAt: "2026-01-02T00:00:00Z", sourceId: "discord:1", sourceTitle: "#book-club" };
    const open = async (rows: Row[], over: Record<string, unknown> = {}) => {
      const core = { stored: rows };
      const appendMemories = vi.fn(async (add: Row[]) => { core.stored = [...core.stored, ...add]; });
      stub({
        ...local, getPersona: persona, listMemories: async () => [...core.stored], listProjects: [], memoryOwnerIds: ["me"], appendMemories,
        deleteMemories: async (ids: string[]) => { const n = core.stored.length; core.stored = core.stored.filter((m) => !ids.includes(m.id)); return n - core.stored.length; },
        ...over,
      });
      const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
      const root = await mount(PersonaPanel);
      const click = async (b: HTMLButtonElement | null | undefined): Promise<void> => { await act(async () => { b!.click(); }); await flush(); };
      return {
        root, core, appendMemories,
        press: (text: string) => click(button(root, text)),
        del: (id: string) => click(root.querySelector<HTMLButtonElement>(`[data-memory-id="${id}"] .bean-memory-del`)),
        line: () => root.querySelector(".bean-memory-forgot-line")?.textContent,
        ids: () => [...root.querySelectorAll<HTMLElement>(".bean-memory-item")].map((r) => r.dataset.memoryId).sort(),
      };
    };

    it("puts back the same rows, for the latest forget only", async () => {
      const p = await open([full, second]);
      await p.del("b");
      await p.del("a");
      expect(p.line()).toBe('Forgot "Prefers paperbacks"');
      await p.press("Undo");
      expect(p.appendMemories.mock.calls).toEqual([[[full]]]);
      expect(p.line()).toBeUndefined();
      expect(p.ids()).toEqual(["a"]);
    });

    it("a bulk forget counts the rows a search hides, and Undo brings them all back", async () => {
      const p = await open([full, second]);
      const search = p.root.querySelector<HTMLInputElement>(".bean-memory-search")!;
      act(() => { search.value = "paperbacks"; search.dispatchEvent(new Event("input")); });
      expect(p.ids()).toEqual(["a"]);
      await p.press("Forget all 2 from here");
      expect(p.line()).toBe("Forgot 2 facts from #book-club");
      await p.press("Undo");
      expect(p.core.stored).toEqual([full, second]);
    });

    it("a failed delete brings the facts back with no Undo", async () => {
      const p = await open([full], { deleteMemories: async () => { throw ipcError("db locked"); } });
      await p.del("a");
      expect(p.root.querySelector("[role=alert]")!.textContent).toBe("Couldn't forget: db locked");
      expect(p.root.textContent).not.toContain("Save failed");
      expect(p.ids()).toEqual(["a"]);
      expect(button(p.root, "Undo")).toBeUndefined();
    });

    it("a failed Undo stays, says why and can be pressed again; not twice while it runs", async () => {
      let answer!: { ok: () => void; fail: (e: Error) => void };
      const appendMemories = vi.fn(() => new Promise<void>((ok, fail) => { answer = { ok, fail }; }));
      const p = await open([full], { appendMemories });
      await p.del("a");
      await p.press("Undo");
      expect(button(p.root, "Undo")!.disabled).toBe(true);
      await act(async () => { answer.fail(ipcError("db locked")); });
      await flush();
      expect(p.root.querySelector("[role=alert]")!.textContent).toBe("Couldn't undo: db locked");
      await p.press("Undo");
      expect(appendMemories).toHaveBeenCalledTimes(2);
      await act(async () => { answer.ok(); });
      await flush();
      expect(p.line()).toBeUndefined();
    });

    it("facts already deleted elsewhere: the real count, no Undo", async () => {
      const p = await open([full, second]);
      p.core.stored = [full];
      await p.press("Forget all 2 from here");
      expect(p.line()).toBe("Forgot 1 of 2 facts from #book-club · the rest were already gone");
      expect(button(p.root, "Undo")).toBeUndefined();
    });

    it("removing a blank row keeps the earlier Undo", async () => {
      const p = await open([full, { id: "blank", text: "", createdAt: "2026-01-03T00:00:00Z" }]);
      await p.del("a");
      await p.del("blank");
      expect(p.ids()).toEqual([]);
      expect(p.line()).toBe('Forgot "Prefers paperbacks"');
      expect(button(p.root, "Undo")!.disabled).toBe(false);
    });

    it("is disabled while the core is away", async () => {
      let status: (s: unknown) => void = () => {};
      const p = await open([full], { onCoreStatus: (cb: (s: unknown) => void) => { status = cb; return () => {}; } });
      await p.del("a");
      await p.press("Recent");
      await act(async () => { status({ kind: "remote", host: "me@box", state: "reconnecting" }); });
      expect(button(p.root, "Undo")!.disabled).toBe(true);
    });
  });
});

describe("SettingsWindow", () => {
  const config = {
    openaiApiKey: "", apiKeySet: true, model: "m1", terminalApp: "", editorApp: "", delegateCli: "claude", systemControls: false,
    webSearch: false, autoMemory: true, disabledClis: [], gitName: "", gitEmail: "", proactivity: "medium",
    paths: { config: "/c", skills: "/s", projects: "/p", persona: "/q" },
  };
  const base = { ...local, getTheme: "hearth", detectedClis: [], routinesSinkRecipients: {}, destinationsList: [], channelProjectsList: [], listProjects: [], chatopsStatus: { discord: { running: false, enabled: false }, teams: { running: false, enabled: false } } };

  it("Save sends only the fields edited here", async () => {
    const saveConfig = vi.fn(async () => {});
    stub({ ...base, getConfig: config, saveConfig });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    const model = root.querySelector<HTMLInputElement>('input[placeholder="gpt-4o-mini"]')!;
    act(() => { model.value = "m2"; model.dispatchEvent(new Event("input")); });
    await act(async () => { button(root, "Save")!.click(); });
    await flush();
    expect(saveConfig).toHaveBeenCalledWith({ model: "m2" });
  });

  it("a failed config read says which core with Retry, never an endless Loading", async () => {
    let fail = true;
    stub({ ...base, coreStatus: { kind: "remote", host: "me@box", state: "attached" }, getConfig: async () => { if (fail) throw ipcError("timed out"); return config; } });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    expect(root.querySelector(".bean-read-failed")!.textContent).toContain("Couldn't reach me@box: timed out");
    fail = false;
    await act(async () => { button(root, "Retry")!.click(); });
    await flush();
    expect(root.querySelector(".bean-read-failed")).toBeNull();
    expect(button(root, "Save")!.disabled).toBe(false);
  });

  it("bot Start is disabled with the reason on a core that doesn't run it; status unknown until read", async () => {
    stub({
      ...base, coreStatus: { kind: "remote", host: "me@box", state: "attached" },
      handshake: { ...local.handshake, core: "0.9.0", ops: ["getConfig"] }, getConfig: config,
      chatopsStatus: async () => { throw ipcError("chatopsStatus is not allowed over a remote attach."); },
    });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    const labels = [...root.querySelectorAll(".bean-chatops-label")].map((l) => l.textContent);
    expect(labels).toContain("Discord — unknown");
    const start = button(root, "Start")!;
    expect(start.disabled).toBe(true);
    expect(start.title).toBe("This core is too old for that — update it in About.");
  });

  it("another Mac's app as the core (#1977): no system controls, and its update is said to be there", async () => {
    const remote = { coreStatus: { kind: "remote", host: "me@studio", state: "attached", app: true } };
    stub({ ...base, ...remote, handshake: { ...local.handshake, core: "0.9.0", ops: ["getConfig"], app: true }, getConfig: config });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    expect(root.textContent).not.toContain("System controls");
    expect(button(root, "Start")!.title).toBe("This core is Bean's Mac app. Update Bean on that Mac.");
    expect(root.querySelector("#devices")!.textContent).toContain("This Mac uses me@studio's Bean. Add me@studio on your phone.");
    expect(root.querySelector("#devices input")).toBeNull();
    const { CoreUpdate } = await import("../src/renderer/components/about/CoreUpdate.js");
    const about = await mount(CoreUpdate);
    expect(about.textContent).toContain("This core is Bean's Mac app. Update Bean on that Mac.");
    expect(about.querySelector("button")).toBeNull();
  });

  describe("Other devices, on this Mac's own core (#1977)", () => {
    const access = {
      enabled: true, devices: [{ name: "iPhone", connected: true }, { name: "iPad", connected: false, leftAt: new Date(2026, 0, 1, 14, 14).getTime() }],
      privateOn: [] as string[], remoteLogin: "on", fingerprint: "SHA256:abc", host: "studio.local", user: "me",
    };
    const devices = async (status: object, more: object = {}) => {
      stub({ ...base, getConfig: config, deviceAccessStatus: status, ...more });
      const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
      const el = (await mount(SettingsWindow)).querySelector<HTMLElement>("#devices")!;
      return { el, box: el.querySelector<HTMLInputElement>('input[type="checkbox"]')! };
    };
    const click = async (el: HTMLElement): Promise<void> => { await act(async () => { el.click(); }); await flush(); };

    it("off: the switch and nothing else", async () => {
      const { el, box } = await devices({ ...access, enabled: false });
      expect([box.checked, box.disabled]).toEqual([false, false]);
      expect(el.textContent).not.toContain("Fingerprint");
    });

    it("on: who is here, and a device is set up by its kind and key", async () => {
      const devicePairingCommand = vi.fn(async () => ({ command: "(umask 077; …)" }));
      const { el } = await devices(access, { devicePairingCommand });
      expect(el.textContent).toContain("iPhone · connected");
      expect(el.textContent).toMatch(/iPad · last connected 2:14\sPM/);
      expect(el.textContent).toContain("SHA256:abc");
      await click(button(el, "iPad")!);
      const key = el.querySelector<HTMLInputElement>('input[type="text"]')!;
      act(() => { key.value = "ssh-ed25519 AAAA"; key.dispatchEvent(new Event("input")); });
      await click(button(el, "Set up")!);
      expect(devicePairingCommand).toHaveBeenCalledWith("ssh-ed25519 AAAA", "ipad");
      expect(el.querySelector("code")!.textContent).toBe("(umask 077; …)");
    });

    it("Remote Login off is said, and nothing is set up without a fingerprint", async () => {
      const { el } = await devices({ ...access, remoteLogin: "off", fingerprint: undefined });
      expect(el.textContent).toContain("Remote Login is off. Turn it on in System Settings → General → Sharing.");
      const key = el.querySelector<HTMLInputElement>('input[type="text"]')!;
      act(() => { key.value = "k"; key.dispatchEvent(new Event("input")); });
      expect(button(el, "Set up")!.disabled).toBe(true);
    });

    it("turning it off asks first when a private chat ends, and says when it couldn't be saved", async () => {
      const deviceAccessSet = vi.fn(async () => ({ error: "Devices are disconnected, but this couldn't be saved." }));
      const { el, box } = await devices({ ...access, privateOn: ["iPhone"] }, { deviceAccessSet });
      await click(box);
      expect(deviceAccessSet).not.toHaveBeenCalled();
      expect([box.checked, el.textContent]).toEqual([true, expect.stringContaining("Turning this off ends a private chat on iPhone.")]);
      await click(button(el, "Keep on")!);
      expect(button(el, "Turn off")).toBeUndefined();
      await click(box);
      await click(button(el, "Turn off")!);
      expect(deviceAccessSet).toHaveBeenCalledWith(false);
      expect(el.querySelector('[role="alert"]')!.textContent).toContain("couldn't be saved");
    });

    it("a private chat opened since the last poll is asked about too; none, or no answer, turns it off at once", async () => {
      for (const [privateOn, asks] of [[["iPhone"], true], [[], false], [undefined, false]] as const) {
        const deviceAccessSet = vi.fn(async () => ({}));
        let reads = 0;
        const { el, box } = await devices(async () => {
          if (++reads === 2 && !privateOn) throw new Error("timed out");
          return { ...access, privateOn: reads > 1 && privateOn ? privateOn : [] };
        }, { deviceAccessSet });
        await click(box);
        expect(deviceAccessSet).toHaveBeenCalledTimes(asks ? 0 : 1);
        expect(button(el, "Turn off") !== undefined).toBe(asks);
      }
    });

    it("bean-core serves the devices: the switch is off limits, and why", async () => {
      const { el, box } = await devices({ ...access, enabled: false, blocked: "bean-core" });
      expect(box.disabled).toBe(true);
      expect(el.textContent).toContain("Another Bean on this Mac (bean-core) is serving your devices. This switch doesn't control it. Stop bean-core to disconnect them.");
    });
  });
});

describe("Settings → Phone notifications (#1978)", () => {
  const config = {
    openaiApiKey: "", apiKeySet: true, model: "m1", terminalApp: "", editorApp: "", delegateCli: "claude", systemControls: false,
    webSearch: false, autoMemory: true, disabledClis: [], gitName: "", gitEmail: "", proactivity: "medium",
    paths: { config: "/c", skills: "/s", projects: "/p", persona: "/q" },
  };
  const base = { ...local, getTheme: "hearth", getConfig: config, detectedClis: [], routinesSinkRecipients: {}, destinationsList: [], channelProjectsList: [], listProjects: [], chatopsStatus: {} };
  const remote = (ops: string[]) => ({ coreStatus: { kind: "remote", host: "me@box", state: "attached" }, handshake: { ...local.handshake, platform: "linux", ops: ["getConfig", ...ops] } });
  const both = ["pushStatus", "pushTest"];
  const card = async (answers: object) => {
    vi.resetModules(); // the handshake is kept per window
    stub({ ...base, ...answers });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    return (await mount(SettingsWindow)).querySelector<HTMLElement>("#phone-notifications");
  };
  const ready = { key: "ready", phoneCount: 2 };

  it("says how the pushes do", async () => {
    const at = new Date(2026, 0, 1, 14, 2).getTime();
    for (const [pushStatus, line, tests] of [
      [{ key: "missing", phoneCount: 0 }, "Not set up.", false],
      [{ key: "missing", phoneCount: 2 }, "No Apple key · 2 phones registered", false],
      [{ key: "missing", phoneCount: 1 }, "No Apple key · 1 phone registered", false],
      [{ key: { error: "it's a link, not a file" }, phoneCount: 1 }, "Can't use ~/.bean/apns.json: it's a link, not a file", false],
      [{ key: "ready", phoneCount: 0 }, "No phones registered. Open Bean on your phone once.", false],
      [ready, "Ready to test · 2 phones", true],
      [{ ...ready, lastFailure: { reason: "Couldn't reach Apple", at } }, "Last push failed: Couldn't reach Apple · 14:02", true],
    ] as const) {
      const el = (await card({ ...remote(both), pushStatus }))!;
      expect(el.textContent).toContain(line);
      expect(button(el, "Send test push") !== undefined, line).toBe(tests);
    }
  });

  it("the test says what came of it, never that it was delivered", async () => {
    for (const [answer, line] of [
      [{ sent: 2, total: 2 }, "Sent to 2 phones"], [{ sent: 1, total: 1 }, "Sent to 1 phone"],
      [{ sent: 1, total: 2, error: "Couldn't reach Apple" }, "Sent to 1 of 2: Couldn't reach Apple"],
      [{ sent: 0, total: 2, error: "Apple didn't accept the key" }, "Not sent: Apple didn't accept the key"],
      [undefined, "Not sent: timed out"],
    ] as const) {
      let done!: () => void;
      const waits = new Promise<void>((r) => { done = r; });
      const pushStatus = vi.fn(async () => ready);
      const el = (await card({ ...remote(both), pushStatus, pushTest: async () => { await waits; if (!answer) throw ipcError("timed out"); return answer; } }))!;
      await act(async () => { button(el, "Send test push")!.click(); });
      expect(button(el, "Sending…")!.disabled).toBe(true);
      const reads = pushStatus.mock.calls.length;
      done();
      await flush();
      expect(el.textContent).toContain(line);
      expect(el.textContent).not.toContain("elivered");
      expect(pushStatus.mock.calls.length).toBe(reads + 1);
    }
  });

  it("goes by what the core runs: no card without pushStatus, no button without pushTest; a Windows shell has it too", async () => {
    expect(await card({ ...remote(["pushTest"]), pushStatus: ready })).toBeNull();
    const el = (await card({ ...remote(["pushStatus"]), pushStatus: ready }))!;
    expect([el.textContent!.includes("Ready to test"), button(el, "Send test push")]).toEqual([true, undefined]);
    vi.doMock("../src/renderer/shared/mod-key.js", async (original) => ({ ...await original<object>(), SHELL_MAC: false }));
    try {
      expect(button((await card({ ...remote(both), pushStatus: ready }))!, "Send test push")).toBeDefined();
      expect(document.body.lastElementChild!.querySelector("#devices")).toBeNull();
    } finally { vi.doUnmock("../src/renderer/shared/mod-key.js"); }
  });

  it("on this Mac's own core only while its devices may connect", async () => {
    const access = { enabled: true, devices: [], privateOn: [], remoteLogin: "on", fingerprint: "SHA256:abc", host: "studio.local", user: "me" };
    let status: object = access;
    const deviceAccessSet = async (enabled: boolean) => { status = { ...access, enabled }; return {}; };
    const el = await card({ pushStatus: ready, deviceAccessStatus: async () => status, deviceAccessSet });
    expect(el!.textContent).toContain("Ready to test · 2 phones");
    await act(async () => { document.querySelector<HTMLInputElement>('#devices input[type="checkbox"]')!.click(); });
    await flush();
    expect(document.querySelector("#phone-notifications")).toBeNull();
    for (const off of [{ ...access, enabled: false }, { ...access, blocked: "bean-core" }]) expect(await card({ pushStatus: ready, deviceAccessStatus: off })).toBeNull();
  });
});

describe("review round 1 (#1533)", () => {
  const config = {
    openaiApiKey: "", apiKeySet: true, model: "m1", terminalApp: "", editorApp: "", delegateCli: "claude", systemControls: false,
    webSearch: false, autoMemory: true, disabledClis: [], gitName: "", gitEmail: "", proactivity: "medium",
    paths: { config: "/c", skills: "/s", projects: "/p", persona: "/q" },
  };
  const settingsBase = { ...local, getTheme: "hearth", detectedClis: [], routinesSinkRecipients: {}, destinationsList: [], channelProjectsList: [], listProjects: [], chatopsStatus: {} };

  /** A status feed the test drives: a drop then a reattach fires every useOnAttached. */
  let statusCb: (st: unknown) => void = () => {};
  const feed = { onCoreStatus: (cb: (st: unknown) => void) => { statusCb = cb; } };
  const reattach = async (): Promise<void> => {
    await act(async () => { statusCb({ kind: "remote", host: "me@box", state: "reconnecting" }); });
    await act(async () => { statusCb({ kind: "remote", host: "me@box", state: "attached" }); });
  };

  it("Settings: a reattach read answering after an edit doesn't overwrite it", async () => {
    let answer!: (c: typeof config) => void;
    let reads = 0;
    stub({ ...settingsBase, ...feed, getConfig: () => { reads++; return reads === 1 ? Promise.resolve(config) : new Promise((r) => { answer = r; }); } });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    await reattach();
    expect(reads).toBe(2); // clean form: the reattach reads again
    const model = root.querySelector<HTMLInputElement>('input[placeholder="gpt-4o-mini"]')!;
    act(() => { model.value = "typed"; model.dispatchEvent(new Event("input")); });
    await act(async () => { answer({ ...config, model: "from-core" }); });
    await flush();
    expect(model.value).toBe("typed");
  });

  it("Settings: a form whose first read failed is clean — the reattach reads it", async () => {
    let reads = 0;
    stub({ ...settingsBase, ...feed, getConfig: async () => { if (++reads === 1) throw ipcError("offline"); return config; } });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    await reattach();
    await flush();
    expect(root.querySelector<HTMLInputElement>('input[placeholder="gpt-4o-mini"]')!.value).toBe("m1");
  });

  it("Persona: text typed into a row whose append is pending survives a refresh", async () => {
    let appended!: () => void;
    stub({ ...local, getPersona: persona, listMemories: [], appendMemories: () => new Promise<void>((r) => { appended = r; }) });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    await act(async () => { button(root, "+ Add about you")!.click(); });
    const input = root.querySelector<HTMLInputElement>(".bean-memory-input")!;
    act(() => { input.value = "likes tea"; input.dispatchEvent(new Event("input")); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(root.querySelector<HTMLInputElement>(".bean-memory-input")!.value).toBe("likes tea");
    appended();
  });

  it("Channel projects: a reattach read sent during a save never restores the old grants", async () => {
    const scope = (paths: string[]) => [{ surface: "discord", scopeId: "c1", label: "#general", detail: "", projectPaths: paths }];
    let stale!: (v: unknown) => void;
    let saved!: () => void;
    let lists = 0;
    let current = ["/a"];
    stub({
      ...local, ...feed, listProjects: [{ name: "a", path: "/a" }, { name: "b", path: "/b" }],
      channelProjectsList: () => (++lists === 2 ? new Promise((r) => { stale = r; }) : Promise.resolve(scope(current))),
      channelProjectsSet: (_s: string, _id: string, next: string[]) => new Promise((r) => { current = next; saved = () => r(scope(next)); }),
    });
    const { ChannelProjectsList } = await import("../src/renderer/components/settings/ChannelProjectsList.js");
    const root = await mount(ChannelProjectsList);
    const box = (name: string): HTMLInputElement => [...root.querySelectorAll("label")].find((l) => l.textContent === name)!.querySelector("input")!;
    await act(async () => { box("a").click(); }); // revoke /a — the save is out
    await reattach(); // a read that will answer late, still holding /a
    await act(async () => { saved(); });
    await flush();
    await act(async () => { stale(scope(["/a"])); });
    await flush();
    expect(box("a").checked).toBe(false);
  });

  it("Settings: the config fields stay disabled until the core's first answer, so nothing typed is overwritten", async () => {
    let answer!: (c: typeof config) => void;
    stub({ ...settingsBase, ...feed, getConfig: () => new Promise((r) => { answer = r; }) });
    const { SettingsWindow } = await import("../src/renderer/components/settings/SettingsWindow.js");
    const root = await mount(SettingsWindow);
    const model = root.querySelector<HTMLInputElement>('input[placeholder="gpt-4o-mini"]')!;
    expect(model.closest("fieldset")!.disabled).toBe(true);
    await act(async () => { answer(config); });
    await flush();
    expect(model.closest("fieldset")!.disabled).toBe(false);
    expect(model.value).toBe("m1");
  });

  it("Persona: a refresh returning the stored (blank) copy of a row keeps the text typed into it", async () => {
    stub({ ...local, getPersona: persona, listMemories: async () => [{ id: "m1", text: "", createdAt: "2026-01-01T00:00:00Z" }], updateMemory: () => new Promise(() => {}) });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    const input = root.querySelector<HTMLInputElement>(".bean-memory-input")!;
    act(() => { input.value = "likes tea"; input.dispatchEvent(new Event("input")); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(root.querySelector<HTMLInputElement>(".bean-memory-input")!.value).toBe("likes tea");
  });

  it("Persona: a refresh sent before an add, answering after its append, doesn't drop the row", async () => {
    let answerOld!: (v: unknown) => void;
    let reads = 0;
    stub({
      ...local, getPersona: persona, appendMemories: async () => {},
      listMemories: () => (++reads === 2 ? new Promise((r) => { answerOld = r; }) : Promise.resolve([])),
    });
    const { PersonaPanel } = await import("../src/renderer/components/persona/PersonaPanel.js");
    const root = await mount(PersonaPanel);
    await act(async () => { window.dispatchEvent(new Event("focus")); }); // the old read goes out
    await act(async () => { button(root, "+ Add about you")!.click(); });
    await flush(); // the append is acknowledged
    await act(async () => { answerOld([]); });
    await flush();
    expect(root.querySelectorAll(".bean-memory-input")).toHaveLength(1);
  });

  it("Channel projects: ticks are locked while a reattach read is out", async () => {
    let answer!: (v: unknown) => void;
    let lists = 0;
    const scope = [{ surface: "discord", scopeId: "c1", label: "#general", detail: "", projectPaths: ["/a"] }];
    stub({
      ...local, ...feed, listProjects: [{ name: "a", path: "/a" }, { name: "b", path: "/b" }],
      channelProjectsList: () => (++lists === 2 ? new Promise((r) => { answer = r; }) : Promise.resolve(scope)),
    });
    const { ChannelProjectsList } = await import("../src/renderer/components/settings/ChannelProjectsList.js");
    const root = await mount(ChannelProjectsList);
    const boxes = (): HTMLInputElement[] => [...root.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    expect(boxes().every((b) => !b.disabled)).toBe(true);
    await reattach();
    expect(boxes().every((b) => b.disabled)).toBe(true);
    await act(async () => { answer(scope); });
    await flush();
    expect(boxes().every((b) => !b.disabled)).toBe(true);
  });
});

describe("note image lookups", () => {
  it("a failed lookup isn't cached: the next ask (after a reconnect) gets the image", async () => {
    let fail = true;
    const noteImage = vi.fn(async () => { if (fail) throw ipcError("offline"); return "data:image/png;base64,AAAA"; });
    stub({ noteImage });
    const { lookupCached } = await import("../src/renderer/shared/note-images.js");
    expect(await lookupCached("a")).toBeUndefined();
    fail = false;
    expect(await lookupCached("a")).toBe("data:image/png;base64,AAAA");
    expect(await lookupCached("a")).toBe("data:image/png;base64,AAAA");
    expect(noteImage).toHaveBeenCalledTimes(2); // the resolved URL is cached
  });
});

// #1541: an edit saves against the version it began from; a newer one says so instead of being overwritten.
describe("NotesPanel", () => {
  const note = (version: number, body: string) => ({ slug: "n1", title: "Trip", body, version, created: "2026-01-01", updated: "2026-01-02", source: "manual" });

  it("captures the version when editing begins; a conflict offers Reload or Save as new", async () => {
    let listed = note(1, "one");
    const saves: Record<string, unknown>[] = [];
    let conflict = true;
    stub({
      ...local, coreStatus: { kind: "remote", host: "me@box", state: "attached" },
      handshake: { ...local.handshake, ops: ["listNotes", "saveNote", "listProjects"] },
      listNotes: async () => [listed], listProjects: [],
      saveNote: async (d: Record<string, unknown>) => {
        saves.push(d);
        if (d.slug && conflict) throw ipcError("note n1 changed since Bean read it");
        return d.slug ?? "n2";
      },
    });
    const { NotesPanel } = await import("../src/renderer/components/notes/NotesPanel.js");
    const root = await mount(NotesPanel);
    await act(async () => { (root.querySelector(".bean-notes-idx") as HTMLElement).click(); });
    await act(async () => { button(root, "Edit note")!.click(); });
    // Another machine saves v2; a focus refresh under the open editor doesn't move the base.
    listed = note(2, "two");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    await act(async () => { button(root, "Save")!.click(); });
    await flush();
    expect(saves[0]).toMatchObject({ slug: "n1", expectedVersion: 1 });
    expect(root.querySelector(".bean-notes-conflict")!.textContent).toContain("Changed on me@box — Reload or Save as new");
    await act(async () => { button(root, "Reload")!.click(); });
    await flush();
    expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("two");
    expect(root.querySelector(".bean-notes-conflict")).toBeNull();
    conflict = false;
    await act(async () => { button(root, "Save")!.click(); });
    await flush();
    expect(saves[1]).toMatchObject({ slug: "n1", expectedVersion: 2 });
    expect(root.querySelector("textarea")).toBeNull(); // saved: back to the note
  });

  it("an in-place write while the list still loads after a save sends the version it saw (#1541 review)", async () => {
    let stored: ReturnType<typeof note> & { project?: string } = note(1, "one");
    let release: (() => void) | undefined;
    let holdNext = false;
    const saves: Record<string, unknown>[] = [];
    stub({
      ...local, listProjects: [{ name: "Trip", path: "/p/trip" }],
      listNotes: async () => {
        if (holdNext) { holdNext = false; await new Promise<void>((r) => { release = r; }); }
        return [stored];
      },
      saveNote: async (d: Record<string, unknown>) => {
        saves.push(d);
        if (d.expectedVersion !== stored.version) throw ipcError("note n1 changed since Bean read it");
        stored = { ...stored, body: d.body as string, project: d.project as string | undefined, version: stored.version + 1 };
        holdNext = true;
        return "n1";
      },
    });
    const { NotesPanel } = await import("../src/renderer/components/notes/NotesPanel.js");
    const root = await mount(NotesPanel);
    await act(async () => { (root.querySelector(".bean-notes-idx") as HTMLElement).click(); });
    await act(async () => { button(root, "Edit note")!.click(); });
    const area = root.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => { area.value = "two"; area.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { button(root, "Save")!.click(); });
    await flush();
    // The list read after the save is still out: the view shows v1's body. A project chip writes against v1.
    await act(async () => { (root.querySelector(".bean-skills-project-chip") as HTMLElement).click(); });
    await flush();
    expect(saves[1]).toMatchObject({ slug: "n1", project: "/p/trip", expectedVersion: 1 });
    expect(stored).toMatchObject({ body: "two", version: 2 }); // the edit survives: no old body written back
    expect(root.querySelector(".bean-status--error")?.textContent).toContain("changed meanwhile");
    release?.();
    await flush();
  });

  it("a write that went through closes the editor even when the list read after it fails", async () => {
    let fail = false;
    stub({
      ...local, listProjects: [],
      listNotes: async () => { if (fail) throw ipcError("db locked"); return [note(1, "one")]; },
      saveNote: async () => { fail = true; return "n1"; },
    });
    const { NotesPanel } = await import("../src/renderer/components/notes/NotesPanel.js");
    const root = await mount(NotesPanel);
    await act(async () => { (root.querySelector(".bean-notes-idx") as HTMLElement).click(); });
    await act(async () => { button(root, "Edit note")!.click(); });
    await act(async () => { button(root, "Save")!.click(); });
    await flush();
    expect(root.querySelector("textarea")).toBeNull();
    // The failed read says so with Retry; nothing reads as a failed save.
    expect(root.querySelector(".bean-status--error")?.textContent).toBe("db locked Retry");
  });
});
