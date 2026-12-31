import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCore, coreCli, coreFile, coreLabel, loadCoreChoice, oneTimeCommand, parseRemoteCore, probeCore, saveCoreChoice, sshArgs } from "../src/core-store.js";

describe("core choice (#810, #811)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bean-core-store-"));

  it("first run: a Mac runs its local core, elsewhere no core", async () => {
    const file = coreFile(join(dir, "none"));
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: "local", cores: [] });
    expect(await loadCoreChoice(file, "win32")).toEqual({ selected: null, cores: [] });
  });

  it("a save that fails leaves the last one whole (#1950)", async () => {
    const file = coreFile(dir);
    await saveCoreChoice(file, { selected: "local", cores: [] });
    await mkdir(`${file}.tmp`); // nothing can be written there
    await expect(saveCoreChoice(file, { selected: null, cores: [] })).rejects.toThrow();
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: "local", cores: [] });
    await rm(`${file}.tmp`, { recursive: true });
  });

  it("keeps a saved choice; an unknown id is no core; corrupt falls back", async () => {
    const file = coreFile(dir);
    await saveCoreChoice(file, { selected: null, cores: [] });
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: null, cores: [] });
    await saveCoreChoice(file, { selected: "local", cores: [] });
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: "local", cores: [] });
    // Local is macOS-only (#813): a cores.json carried to Windows boots with no core.
    expect(await loadCoreChoice(file, "win32")).toEqual({ selected: null, cores: [] });
    await writeFile(file, JSON.stringify({ selected: "remote-1" }));
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: null, cores: [] });
    await writeFile(file, "{not json");
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: "local", cores: [] });
  });

  it("selects a saved remote core and drops malformed entries", async () => {
    const file = coreFile(dir);
    const good = { id: "a", host: "me@box", container: "bean" };
    await writeFile(file, JSON.stringify({ selected: "a", cores: [good, { id: "b", host: "-oProxyCommand=x" }, { host: "me@x" }] }));
    expect(await loadCoreChoice(file, "darwin")).toEqual({ selected: "a", cores: [good] });
  });
});

describe("remote core entries", () => {
  it("accepts user@host and an optional container; refuses option and shell characters", () => {
    expect(parseRemoteCore(" me@box.lan ", "")).toEqual({ host: "me@box.lan" });
    expect(parseRemoteCore("box", "bean-core_1")).toEqual({ host: "box", container: "bean-core_1" });
    for (const bad of ["-oProxyCommand=evil", "me@box; rm -rf ~", "me@box bean", "", "me@", "$(x)@box", "-oX=y@box"]) {
      expect(parseRemoteCore(bad, ""), bad).toHaveProperty("error");
    }
    expect(parseRemoteCore("me@box", "x; rm")).toHaveProperty("error");
    expect(parseRemoteCore("me@box", "-it")).toHaveProperty("error");
  });

  it("adds once per host + container, and labels them", () => {
    const first = addCore({ selected: null, cores: [] }, { host: "me@box" });
    const again = addCore(first.choice, { host: "me@box" });
    expect(again.core.id).toBe(first.core.id);
    expect(again.choice.cores).toHaveLength(1);
    expect(addCore(first.choice, { host: "me@box", container: "c" }).choice.cores).toHaveLength(2);
    expect(coreLabel({ host: "me@box", container: "c" })).toBe("me@box · c");
  });

  it("ssh argv: fixed options, key auth only, host keys checked, `--` before the host", () => {
    const args = sshArgs({ host: "me@box", container: "bean" });
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args.slice(args.indexOf("--"))).toEqual(["--", "me@box", "docker", "exec", "-i", "bean", "bean-core", "attach"]);
    // Native: the wrapper by full path — macOS ssh commands get no /usr/local/bin on PATH.
    expect(sshArgs({ host: "box" }).slice(-3)).toEqual(["box", "/usr/local/bin/bean-core", "attach"]);
  });
});

describe("coreCli (#838)", () => {
  it("runs bean-core on the core's machine, or in its container", () => {
    expect(coreCli({ host: "me@box" })).toBe("ssh me@box /usr/local/bin/bean-core");
    expect(coreCli({ host: "me@box", container: "bean" })).toBe("ssh me@box docker exec -i bean bean-core");
  });
});

describe("oneTimeCommand (#813)", () => {
  it("is ssh-copy-id on a Mac and the PowerShell equivalent on Windows", () => {
    expect(oneTimeCommand({ host: "me@box" }, "darwin")).toBe("ssh-copy-id me@box");
    expect(oneTimeCommand({ host: "me@box" }, "win32"))
      .toBe('type $env:USERPROFILE\\.ssh\\id_ed25519.pub | ssh me@box "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"');
  });
});

describe("probeCore", () => {
  const run = (r: { code: number | null; stdout?: string; stderr?: string; error?: string }) =>
    async () => ({ stdout: "", stderr: "", ...r });

  it("asks bean-core --version over the same ssh argv and accepts its answer", async () => {
    let seen: string[] = [];
    const ok = await probeCore({ host: "me@box", container: "bean" }, async (args) => {
      seen = args;
      return { code: 0, stdout: "bean-core 3.1.0 contract 7\n", stderr: "" };
    });
    expect(ok).toBeUndefined();
    expect(seen.slice(seen.indexOf("--"))).toEqual(["--", "me@box", "docker", "exec", "-i", "bean", "bean-core", "--version"]);
    expect(seen).toContain("BatchMode=yes");
  });

  it("an ssh failure (255) shows ssh's last line and the one-time setup", async () => {
    const err = await probeCore({ host: "me@box" }, run({ code: 255, stderr: "warn\nme@box: Permission denied (publickey).\n" }), "win32");
    expect(err).toContain("Permission denied (publickey)");
    expect(err).toContain("authorized_keys");
  });

  it("a box without bean-core, a non-bean answer, or ssh missing is refused without the key hint", async () => {
    const missing = await probeCore({ host: "me@box" }, run({ code: 127, stderr: "bash: bean-core: command not found" }), "darwin");
    expect(missing).toContain("command not found");
    expect(missing).not.toContain("ssh-copy-id");
    const app = "If that Mac runs the Bean app, set this computer up there in Settings → Other devices.";
    for (const code of [126, 127, 255]) expect(await probeCore({ host: "me@box" }, run({ code }))).toContain(app);
    for (const code of [0, 1, 78, null]) expect(await probeCore({ host: "me@box" }, run({ code }))).not.toContain(app);
    expect(await probeCore({ host: "me@box" }, run({ code: 0, stdout: "hello" }))).toContain("not as bean-core");
    expect(await probeCore({ host: "me@box" }, run({ code: null, error: "spawn ssh ENOENT" }))).toContain("ENOENT");
  });
});
