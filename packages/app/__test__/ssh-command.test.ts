import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import { sshCommand } from "../src/renderer/shared/ssh-command.js";

// Runs `line` in a real sh with `name` stubbed to print its argv, one per line.
const argvOf = (name: string, line: string): string[] =>
  execFileSync("sh", ["-c", `${name}() { for a in "$@"; do printf '%s\\n' "$a"; done; }; ${line}`], { encoding: "utf8" }).trimEnd().split("\n");

const evil = `claude --resume a'b; rm -rf ~ $(id) "q"`;

test("a bare SSH host: ssh -t gets the host and the command as one remote line", () => {
  const argv = argvOf("ssh", sshCommand({ host: "me@box" }, "claude --resume abc"));
  expect(argv).toEqual(["-t", "--", "me@box", "claude --resume abc"]);
  // Quotes and expansions stay literal on this side.
  expect(argvOf("ssh", sshCommand({ host: "me@box" }, evil)).at(-1)).toBe(evil);
});

test("a container core: the remote line is docker exec -it <container> sh -c <command>, quoted again", () => {
  const argv = argvOf("ssh", sshCommand({ host: "me@box", container: "bean" }, evil));
  expect(argv.slice(0, 3)).toEqual(["-t", "--", "me@box"]);
  // What the remote shell makes of that line.
  expect(argvOf("docker", argv[3]!)).toEqual(["exec", "-it", "bean", "sh", "-c", evil]);
});
