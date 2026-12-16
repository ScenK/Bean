import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";

// The first Electron launch of a fresh checkout pays one-time costs — the lazy binary download (pnpm
// skips electron's postinstall) and macOS's first-run checks of the app and its helpers. On a CI runner
// that ate the first test's whole 30 s budget (#1474); pay it here, before any test's clock starts.
export default async function globalSetup(): Promise<void> {
  const home = await makeBeanHome();
  const app = await launchBean({ HOME: home.homeDir });
  try {
    await app.firstWindow();
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
}
