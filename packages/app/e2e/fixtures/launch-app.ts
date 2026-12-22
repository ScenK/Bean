import { _electron as electron, type ElectronApplication } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url)); // packages/app/e2e/fixtures
const appRoot = join(here, "..", ".."); // packages/app
const mainJs = join(appRoot, "dist", "main.js");

/** Electron args that keep a local run off the user's screen, mouse and focus. CI shows real windows;
 * `CI=1` does the same locally, to watch a spec. */
export const backgroundArgs = process.env.CI ? [] : ["-r", join(here, "background.cjs")];

/** Launches the real built Bean app. `env` typically supplies HOME (sandboxed ~/.bean) and
 * OPENAI_BASE_URL (stub server) — see bean-home.ts and stub-openai.ts.
 *
 * Each launch gets its own `--user-data-dir`, isolating Electron's SingletonLock (and other
 * userData) per test run — HOME alone isolates `~/.bean` but not Electron's own lock file,
 * which is resolved via native OS path APIs and would otherwise collide across parallel
 * workers. The temp dir is removed once the caller's `app.close()` resolves.
 *
 * Pass `userDataDir` to reuse one across launches (and own its lifetime) — that's what makes
 * renderer-side localStorage survive a restart, which a test of a remembered UI preference needs. */
export async function launchBean(
  env: Record<string, string>,
  reuseUserDataDir?: string,
): Promise<ElectronApplication> {
  const userDataDir = reuseUserDataDir ?? (await mkdtemp(join(tmpdir(), "bean-e2e-userdata-")));
  // BEAN_E2E_EXECUTABLE = a packaged build's binary (…/Bean.app/Contents/MacOS/Bean): the same
  // specs then smoke-test the compiled app instead of dist/main.js. It has no `-r`, so its windows show.
  const exe = process.env.BEAN_E2E_EXECUTABLE;
  const app = await electron.launch({
    ...(exe ? { executablePath: exe } : {}),
    args: [...(exe ? [] : [...backgroundArgs, mainJs]), `--user-data-dir=${userDataDir}`],
    cwd: appRoot,
    env: { ...process.env, ...env },
  });
  // No WebGL2 in later windows: the terminal falls back to xterm's DOM renderer, whose `.xterm-rows` specs read.
  await app.context().addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      return type === "webgl2" ? null : (getContext as (...a: unknown[]) => unknown).call(this, type, ...rest);
    } as typeof getContext;
  });
  if (reuseUserDataDir === undefined) {
    const originalClose = app.close.bind(app);
    app.close = async () => {
      try {
        await originalClose();
      } finally {
        await rm(userDataDir, { recursive: true, force: true });
      }
    };
  }
  return app;
}
