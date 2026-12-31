import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
};

/** Vitest globalSetup: the run's temp folders all land in one `bt-<pid>-*` folder, removed when the run ends.
 * Short name: tests bind unix sockets under it, and macOS caps a socket path at 104 bytes. */
export default function setup() {
  const root = tmpdir();
  const remove = (dir) => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      console.warn(`could not remove ${dir}: ${e.message}`);
    }
  };
  // A killed run (Turbo kills the other packages when one fails) never reaches its teardown.
  for (const name of readdirSync(root)) {
    const pid = /^bt-(\d+)-/.exec(name)?.[1];
    if (pid && !running(Number(pid))) remove(join(root, name));
  }
  const dir = mkdtempSync(join(root, `bt-${process.pid}-`));
  // Workers start after this and inherit it. TEMP/TMP are what Windows reads.
  Object.assign(process.env, { TMPDIR: dir, TEMP: dir, TMP: dir });
  return () => remove(dir);
}
