import { defineConfig } from "vitest/config";
import { mobileSwap } from "./mobile-swaps.mjs";

const MOBILE = ["__test__/mobile-window.test.ts"];
const setupFiles = ["./__test__/setup.ts"];

export default defineConfig({
  test: {
    projects: [
      { test: { name: "app", setupFiles, exclude: ["**/node_modules/**", "**/dist/**", ...MOBILE] } },
      // The iOS page: the real chat window over src/mobile's stand-ins, as its bundle resolves them.
      { plugins: [{ name: "native-screens", enforce: "pre", resolveId: (path, importer) => mobileSwap(path, importer ?? "") }], test: { name: "mobile", setupFiles, include: MOBILE } },
    ],
  },
});
