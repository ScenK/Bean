// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { PhoneAttachState } from "../src/channels.js";
import { createPhoneAttach, phoneAttachFile } from "../src/phone-attach.js";
import { phoneKey, phoneKeyOptions } from "../src/phone-key.js";
import { PhoneSection } from "../src/renderer/components/settings/PhoneSection.js";

// Real public keys (ssh-keygen), their private halves thrown away.
const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIA1j4zG2GT1qBbaiYygVKx6NvWXUqdI+p5LnAwxoNWT";
const EC = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBHpAcMDQKLRaxy52FRGKMMHIKG8/6JWC45trTY1vWXCGkJQMil5c4UmUFs8FzI2czvrAIhSeJIW7TlUpVoYltiA=";

describe("phoneKey", () => {
  it("takes exactly one key, whitespace around it aside", () => {
    expect(phoneKey(ED)).toBe(ED);
    expect(phoneKey(` ${EC}\n`)).toBe(EC);
  });

  it("refuses anything more, or a key that isn't whole", () => {
    const [, ed64] = ED.split(" ");
    for (const bad of [
      "", "ssh-ed25519", `${ED} me@phone`, `command="sh" ${ED}`, `no-pty ${ED}`, `${ED}\n${EC}`, `${ED}\r${EC}`, `${ED}#`, `# ${ED}`,
      `ssh-ed25519  ${ed64}`, `ssh-ed25519\t${ed64}`, `ssh-rsa ${ed64}`, `ecdsa-sha2-nistp256 ${ed64}`, ED.slice(0, -4), `${ED}AAAA`, EC.replace(/=$/, ""), `ssh-ed25519 ${"A".repeat(68)}`,
    ]) expect(phoneKey(bad), JSON.stringify(bad)).toBeUndefined();
  });
});

it("the options restrict the key to the attach script, whatever the paths hold", () => {
  expect(phoneKeyOptions("/Applications/Bean.app/Contents/MacOS/Bean", "/a/attach.js"))
    .toBe(`restrict,command="/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/Applications/Bean.app/Contents/MacOS/Bean' '/a/attach.js'"`);
  expect(phoneKeyOptions(`/it's`, `/a "b"`)).toBe(`restrict,command="/usr/bin/env ELECTRON_RUN_AS_NODE=1 '/it'\\''s' '/a \\"b\\"'"`);
});

describe("createPhoneAttach", () => {
  let dir: string;
  let file: string;
  let open: number;
  let taken: boolean;
  const create = () => createPhoneAttach({ file, listen: async () => {
    await new Promise((r) => setTimeout(r, 1));
    if (taken) throw new Error("another bean-core is already serving it.");
    open++;
    return { close: () => { open--; } };
  } });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-phone-")); file = phoneAttachFile(dir); open = 0; taken = false; });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("is off until turned on, stays on across launches, and turns off", async () => {
    const p = create();
    expect(await p.state()).toEqual({ on: false });
    expect(existsSync(file)).toBe(false);
    await p.set(true);
    await p.set(true);
    expect([await p.state(), open]).toEqual([{ on: true }, 1]);
    p.close(); // Bean quits
    expect(open).toBe(0);
    const next = create();
    expect([await next.state(), open]).toEqual([{ on: true }, 1]);
    await next.set(false);
    expect([await next.state(), open]).toEqual([{ on: false }, 0]);
    expect(await create().state()).toEqual({ on: false });
    writeFileSync(file, "{nope");
    expect(await create().state()).toEqual({ on: false });
  });

  it("a quick on-off, or a quit, leaves no socket that was still opening", async () => {
    const p = create();
    await Promise.all([p.set(true), p.set(false)]);
    expect(open).toBe(0);
    const on = p.set(true);
    await new Promise((r) => setTimeout(r, 0));
    p.close();
    await on;
    expect(open).toBe(0);
  });

  it("says so when another core has the socket, and turning it off and on tries again", async () => {
    taken = true;
    const p = create();
    await p.set(true);
    expect(await p.state()).toEqual({ on: true, problem: "another bean-core is already serving it." });
    taken = false;
    await p.set(false);
    await p.set(true);
    expect([await p.state(), open]).toEqual([{ on: true }, 1]);
  });

  it("a failed save changes nothing", async () => {
    mkdirSync(file); // writing now fails
    const p = create();
    await expect(p.set(true)).rejects.toThrow();
    expect([await p.state(), open]).toEqual([{ on: false }, 0]);
  });
});

describe("PhoneSection", () => {
  let state: PhoneAttachState;
  let root: HTMLElement;
  const copied = vi.fn(async (_text: string) => {});
  const flush = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const mount = async (): Promise<void> => {
    (window as unknown as { bean: unknown }).bean = { getPhoneAttach: async () => state, setPhoneAttach: async (on: boolean) => (state = { ...state, on }) };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
    root = document.createElement("div");
    document.body.append(root);
    act(() => render(h(PhoneSection, null), root));
    await flush();
  };
  const paste = (text: string): void => {
    const input = root.querySelector<HTMLInputElement>('input[type="text"]')!;
    act(() => { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  beforeEach(() => { copied.mockClear(); });
  afterEach(() => { act(() => render(null, root)); root.remove(); });

  it("offers the key field once it's on, and copies the whole line only for a valid key", async () => {
    state = { on: false, options: 'restrict,command="x"' };
    await mount();
    expect(root.querySelector('input[type="text"]')).toBeNull();
    act(() => { root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await flush();
    expect(root.textContent).toContain("Remote Login must be on");
    const button = root.querySelector("button")!;
    expect(button.disabled).toBe(true);
    paste(`${ED} and more`);
    expect(button.disabled).toBe(true);
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("isn't a phone key");
    paste(ED);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    act(() => { button.click(); });
    await flush();
    expect(copied).toHaveBeenCalledWith(`restrict,command="x" ${ED}`);
    expect(button.textContent).toBe("Copied");
  });

  it("says why the phone can't connect", async () => {
    state = { on: true, problem: "another bean-core is already serving it.", options: "" };
    await mount();
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("another bean-core is already serving it.");
  });
});
