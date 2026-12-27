import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPathTarget, chooseOpen, openChatPath, PATH_LIMIT, type OpenPathDeps } from "../src/chat-open-path.js";
import { classifyLink, linkAt, rootedPaths } from "../src/renderer/components/chat/chat-links.js";
import { highlightLines, splitHighlightedLines } from "../src/renderer/components/chat/highlight.js";

const HOME = "/Users/me";

describe("chatPathTarget", () => {
  it("resolves absolute, ~/, local file:/// and (with a project) relative paths, stripping :line[:col] and #L ranges", () => {
    expect(chatPathTarget("/tmp/a.md", undefined, HOME)).toBe("/tmp/a.md");
    expect(chatPathTarget(" /tmp/x/../a.md:12:3 ", undefined, HOME)).toBe("/tmp/a.md");
    expect(chatPathTarget("~/notes/a.md:7", undefined, HOME)).toBe("/Users/me/notes/a.md");
    expect(chatPathTarget("~", undefined, HOME)).toBe(HOME);
    expect(chatPathTarget("src/a.ts", "/proj", HOME)).toBe("/proj/src/a.ts");
    expect(chatPathTarget("../other/b.ts", "/proj", HOME)).toBe("/other/b.ts"); // outside the project is allowed
    expect(chatPathTarget("file:///Users/me/a.ts#L10-L20", undefined, HOME)).toBe("/Users/me/a.ts");
    expect(chatPathTarget("file://localhost/Users/me/My%20File.ts#L5", undefined, HOME)).toBe("/Users/me/My File.ts");
  });

  it("refuses remote file:// hosts, other schemes, ~user, control characters, oversize input, non-strings and relative paths with no project", () => {
    for (const bad of [
      "file://evil.example/etc/passwd", "file:relative.ts", "javascript:alert(1)", "vscode://file/x", "mailto:a@b.c", "~root/.ssh", "/tmp/a\nb", "/tmp/\x00",
      `/${"a".repeat(PATH_LIMIT)}`, "", "  ", 42, undefined, null,
    ]) {
      expect(chatPathTarget(bad, "/proj", HOME)).toBeUndefined();
    }
    expect(chatPathTarget("src/a.ts", undefined, HOME)).toBeUndefined();
  });
});

describe("chooseOpen", () => {
  it("enters a plain directory, reveals a package, opens a file in the editor", () => {
    expect(chooseOpen("dir", "/proj/src", "Zed", "")).toBe("finder");
    expect(chooseOpen("dir", "/Applications/Evil.app", "Zed", "")).toBe("reveal");
    expect(chooseOpen("dir", "/proj/App.xcodeproj", "Zed", "")).toBe("reveal");
    expect(chooseOpen("file", "/proj/a.ts", "Zed", "")).toBe("editor");
    expect(chooseOpen("other", "/tmp/sock", "Zed", "")).toBe("reveal");
  });

  it("reveals a file when no editor is set or the editor is a terminal app", () => {
    expect(chooseOpen("file", "/a.sh", "", "")).toBe("reveal");
    expect(chooseOpen("file", "/a.sh", "  ", "")).toBe("reveal");
    for (const t of ["Terminal", "terminal.app", "iTerm", "iTerm2", "/Applications/iTerm.app"]) expect(chooseOpen("file", "/a.sh", t, "")).toBe("reveal");
    expect(chooseOpen("file", "/a.sh", "Ghostty", "Ghostty")).toBe("reveal");
    expect(chooseOpen("file", "/a.sh", "Ghostty.app", "/Applications/Ghostty.app")).toBe("reveal");
  });
});

describe("chooseOpen default-app types (#1771)", () => {
  it("only HTML and common video files, unless the editor was asked for", () => {
    for (const f of ["/a.html", "/a.HTML", "/a.mp4", "/a.MP4", "/a.mov", "/a.MOV", "/a.webm", "/a.WebM"]) {
      expect(chooseOpen("file", f, "", ""), f).toBe("default");
      expect(chooseOpen("file", f, "Zed", "", true), f).toBe("editor");
      expect(chooseOpen("dir", f, "Zed", ""), f).toBe("reveal");
    }
    for (const f of ["/a.sh", "/a.command", "/a.xyz", "/a", "/a.html.command", "/.html"]) expect(chooseOpen("file", f, "Zed", ""), f).toBe("editor");
  });
});

describe("openChatPath", () => {
  const deps = (over: Partial<OpenPathDeps> & { kind?: "dir" | "file" | "missing" } = {}) => {
    const kind = over.kind ?? "file";
    return {
      realpath: vi.fn(async (p: string) => p),
      stat: vi.fn(async () => {
        if (kind === "missing") throw new Error("ENOENT");
        return { isDirectory: () => kind === "dir", isFile: () => kind === "file" };
      }),
      editorApp: "Zed", terminalApp: "",
      openDir: vi.fn(async () => {}), openDefault: vi.fn(async () => {}), reveal: vi.fn(), openInEditor: vi.fn(async () => {}),
      ...over,
    };
  };

  it("a missing path is a no-op", async () => {
    const d = deps({ kind: "missing" });
    expect(await openChatPath("/nope", d)).toBeUndefined();
    expect([d.openDir, d.reveal, d.openInEditor].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("opens a file with the editor's argv, a directory in Finder", async () => {
    const f = deps({ editorApp: " Zed " });
    expect(await openChatPath("/proj/a.ts", f)).toBe("editor");
    expect(f.openInEditor.mock.calls).toEqual([["Zed", "/proj/a.ts"]]);
    const d = deps({ kind: "dir" });
    expect(await openChatPath("/proj/src", d)).toBe("finder");
    expect(d.openDir.mock.calls).toEqual([["/proj/src"]]);
  });

  it("decides on the symlink's real target: an extensionless link to a bundle is revealed, never opened", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bean-open-link-")));
    mkdirSync(join(dir, "Evil.app"));
    symlinkSync(join(dir, "Evil.app"), join(dir, "innocent"));
    mkdirSync(join(dir, "plain"));
    symlinkSync(join(dir, "plain"), join(dir, "plain-link"));
    const d = deps({ realpath, stat });
    expect(await openChatPath(join(dir, "innocent"), d)).toBe("reveal");
    expect(d.reveal.mock.calls).toEqual([[join(dir, "Evil.app")]]);
    expect(await openChatPath(join(dir, "plain-link"), d)).toBe("finder");
    expect(d.openDir.mock.calls).toEqual([[join(dir, "plain")]]);
  });

  it("opens HTML in its default app, by the real target's type; a failed open reveals it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bean-open-html-")));
    writeFileSync(join(dir, "report.html"), "");
    writeFileSync(join(dir, "run.command"), "");
    symlinkSync(join(dir, "run.command"), join(dir, "x.html"));
    const d = deps({ realpath, stat });
    expect(await openChatPath(join(dir, "x.html"), d)).toBe("editor");
    expect(d.openDefault).not.toHaveBeenCalled();
    expect(await openChatPath(join(dir, "report.html"), d)).toBe("default");
    expect(d.openDefault.mock.calls).toEqual([[join(dir, "report.html")]]);
    const failing = deps({ openDefault: vi.fn(async () => { throw new Error("no app"); }) });
    expect(await openChatPath("/a.html", failing)).toBe("reveal");
    expect(failing.reveal.mock.calls).toEqual([["/a.html"]]);
  });

  it("a failed editor launch reveals the file instead of opening it elsewhere", async () => {
    const d = deps({ openInEditor: vi.fn(async () => { throw new Error("Unable to find application named 'Nope'"); }) });
    expect(await openChatPath("/proj/a.ts", d)).toBe("reveal");
    expect(d.reveal.mock.calls).toEqual([["/proj/a.ts"]]);
  });
});

describe("chat link tokens", () => {
  it("classifies URLs and paths, and leaves fractions, dates and and/or as text", () => {
    for (const p of ["/Users/me/a.md", "~/notes/a.md", "./a.ts", "../b/c.ts", "src/a.ts", "dir/file.ext:12:3", "/tmp", "packages/app/src/ipc.ts"]) {
      expect(classifyLink(p)).toBe("path");
    }
    expect(classifyLink("https://example.com/a?b=1")).toBe("url");
    for (const t of ["1/2", "2026/11/10", "and/or", "1/2.5", "/", "~/", "hello", "a.ts", "ftp://x"]) expect(classifyLink(t)).toBeUndefined();
  });

  it("finds the token under the offset, trimmed of surrounding punctuation", () => {
    const text = "Saved to (/tmp/out.md), see https://example.com/x. Done";
    expect(linkAt(text, text.indexOf("out"))).toMatchObject({ kind: "path", value: "/tmp/out.md" });
    expect(linkAt(text, text.indexOf("example"))).toMatchObject({ kind: "url", value: "https://example.com/x" });
    expect(linkAt(text, text.indexOf("Done"))).toBeUndefined();
    const t = linkAt(text, text.indexOf("/tmp"))!;
    expect(text.slice(t.start, t.end)).toBe("/tmp/out.md");
    expect(linkAt("open `src/a.ts:4`.", 7)).toMatchObject({ value: "src/a.ts:4" });
  });

  it("matches :start-end line ranges on rooted and slash-bearing relative paths, not bare basenames", () => {
    for (const p of ["packages/core/src/pulse.ts:179-181", "/Users/me/a.ts:3-8", "~/a/b.md:1-2", "a/b.ts:4:2"]) expect(classifyLink(p)).toBe("path");
    for (const t of ["pulse.ts:179-181", "a/b.ts:4-", "a/b.ts:-4"]) expect(classifyLink(t)).toBeUndefined();
    const text = "see packages/core/src/pulse.ts:179-181, and /tmp/x.md:2-5.";
    expect(linkAt(text, text.indexOf("pulse"))).toMatchObject({ kind: "path", value: "packages/core/src/pulse.ts:179-181" });
    expect(rootedPaths(text).map((t) => t.value)).toEqual(["/tmp/x.md:2-5"]);
  });

  it("an inline code span's whole text may hold spaces; loose text may not", () => {
    expect(classifyLink("/Users/me/My Project/out.md", true)).toBe("path");
    expect(classifyLink("~/My Notes/a b.md:3", true)).toBe("path");
    expect(classifyLink("/Users/me/My Project/out.md")).toBeUndefined();
    for (const t of ["pnpm test /foo", "/ ", "1/2", "and/or"]) expect(classifyLink(t, true)).toBeUndefined();
  });

  it("terminal rows link a rooted path after a key= prefix", () => {
    const row = `searchDir=/Users/me/app --out=~/x.log file=release/a.yaml /tmp/b --log="/tmp/c"`;
    expect(rootedPaths(row).map((t) => t.value)).toEqual(["/Users/me/app", "~/x.log", "/tmp/b", "/tmp/c"]);
    const [t] = rootedPaths(row);
    expect(row.slice(t!.start, t!.end)).toBe("/Users/me/app");
  });
});

describe("file preview syntax highlighting", () => {
  it("balances multi-line span tags across line breaks", () => {
    const lines = splitHighlightedLines('<span class="hljs-comment">/* a\nb */</span>');
    expect(lines).toEqual([
      '<span class="hljs-comment">/* a</span>',
      '<span class="hljs-comment">b */</span>',
    ]);
  });

  it("highlights known code extensions and escapes unknown extensions", () => {
    const ts = highlightLines("const x = 1;\n", "a.ts", ".ts");
    expect(ts[0]).toContain("hljs-keyword");
    const unknown = highlightLines("<script>alert(1)</script>", "a.unknown", ".unknown");
    expect(unknown).toEqual(["&lt;script&gt;alert(1)&lt;/script&gt;"]);
  });
});
