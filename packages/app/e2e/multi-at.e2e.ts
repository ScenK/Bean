import { test, expect, type Page } from "@playwright/test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// #1512: a trailing multi-`@` sends one shared bubble to each agent at once; a leg that fails keeps
// its sibling and offers Retry. Fake claude answers each stdin turn and rejects any `--resume` (so
// reopening its ended session fails for real); fake codex answers one `codex exec` turn.
const FAKE_CLAUDE = `#!/bin/sh
case " $* " in *" --resume "*) echo "No conversation found" >&2; exit 1 ;; esac
id=$(uuidgen | tr 'A-Z' 'a-z')
n=0
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*)
      n=$((n+1))
      [ $n -eq 1 ] && echo '{"type":"system","subtype":"init","session_id":"'$id'"}'
      echo '{"type":"user","isReplay":true}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"Claude turn '$n'","session_id":"'$id'"}' ;;
  esac
done
`;
const FAKE_CODEX = `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/argv-codex.txt"
echo '{"type":"thread.started","thread_id":"22222222-2222-4222-8222-222222222222"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Codex examples"}}'
echo '{"type":"turn.completed"}'
`;

test("multi-@: a trailing @claude,@codex fans out in one bubble; a failed leg keeps its sibling and Retry sends it, also after a reload", async () => {
  test.setTimeout(90_000);
  const home = await makeBeanHome({ disabledClis: ["opencode", "agy"], autoMemory: false });
  const bin = join(home.homeDir, "fake-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "claude"), FAKE_CLAUDE, "utf8");
  await writeFile(join(bin, "codex"), FAKE_CODEX, "utf8");
  await chmod(join(bin, "claude"), 0o755);
  await chmod(join(bin, "codex"), 0o755);
  const stub = await startStubOpenAI();
  const app = await launchBean({
    HOME: home.homeDir,
    OPENAI_BASE_URL: stub.url,
    PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  });
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]) as [Page, unknown];
    await chat.waitForLoadState("domcontentloaded");
    await expect(chat.locator(".bean-chat-sidebar-home--active")).toBeVisible();
    const composer = chat.locator(".bean-input--composer");
    const pick = (): Promise<void> => chat.locator(".bean-project-option", { hasText: "demo" }).click();

    // A Claude Code session that has ended: the next @claude reopens it — and this claude refuses.
    await composer.fill("@claude hi");
    await composer.press("Enter");
    await pick();
    await expect(chat.getByText("Claude turn 1", { exact: true })).toBeVisible({ timeout: 25_000 });
    await chat.locator(".bean-agent-banner").getByRole("button", { name: "End" }).click();
    await expect(chat.getByText(/Claude Code ended/)).toBeVisible();
    await expect(chat.getByRole("button", { name: "Continue live" })).toBeEnabled({ timeout: 15_000 });

    await composer.fill("帮我拟定5条例子 ,@claude,@codex");
    await expect(chat.locator(".bean-dest-strip")).toContainText("→ Claude Code · Codex — you'll keep talking to Claude Code");
    await composer.press("Enter");
    await pick();
    const bubble = chat.locator(".bean-bubble--user", { hasText: "帮我拟定5条例子" });
    await expect(chat.getByText("Codex examples")).toBeVisible({ timeout: 25_000 });
    await expect(chat.getByText(/Claude Code didn't get this/)).toBeVisible({ timeout: 15_000 });
    await expect(bubble).toHaveCount(1);
    await expect(bubble.locator(".bean-bubble-to")).toContainText("Codex");
    await expect(bubble.locator(".bean-bubble-to")).not.toContainText("Claude Code");
    await expect(composer).toHaveValue(""); // Codex has it: nothing comes back
    const argv = await readFile(join(home.homeDir, "argv-codex.txt"), "utf8");
    expect(argv).toContain("帮我拟定5条例子");
    expect(argv).toContain("Also sent to Claude Code");

    // Cmd+R: the core keeps the refused message (#1946).
    await chat.reload();
    await chat.locator(".bean-chat-sidebar-home .bean-chat-sidebar-open").click();
    await expect(chat.getByText(/Claude Code didn't get this/)).toBeVisible({ timeout: 15_000 });

    // Retry: that session is known refused now, so the same ask starts a fresh Claude Code, which rejoins the bubble.
    await chat.getByRole("button", { name: "Retry" }).click();
    await expect(chat.getByText("Claude turn 1", { exact: true })).toHaveCount(2, { timeout: 25_000 });
    await expect(bubble).toHaveCount(1);
    await expect(bubble.locator(".bean-bubble-to")).toContainText("Claude Code");
    await expect(bubble.locator(".bean-bubble-to")).toContainText("Codex");
    await expect(chat.getByRole("button", { name: "Retry" })).toHaveCount(0);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
