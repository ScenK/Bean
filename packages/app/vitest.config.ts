import { defineConfig } from "vitest/config";
import { mobileSwap } from "./mobile-swaps.mjs";

const MOBILE = ["__test__/mobile-window.test.ts"];
const TWO_PAGES = ["__test__/handover-interleavings.test.ts"];
const setupFiles = ["./__test__/setup.ts"];

export default defineConfig({
  test: {
    projects: [
      { test: { name: "app", setupFiles, exclude: ["**/node_modules/**", "**/dist/**", ...MOBILE, ...TWO_PAGES] } },
      // The iOS page: the real chat window over src/mobile's stand-ins, as its bundle resolves them.
      { plugins: [{ name: "native-screens", enforce: "pre", resolveId: (path, importer) => mobileSwap(path, importer ?? "") }], test: { name: "mobile", setupFiles, include: MOBILE } },
      // Two chat windows in one process, each with a copy of every module: node's own loader would share Preact.
      // A plugin of its own, or vitest gives it `app`'s server and `inline` is dropped.
      { plugins: [{ name: "two-pages" }], test: { name: "two-pages", setupFiles, include: TWO_PAGES, server: { deps: { inline: [/preact/] } } } },
    ],
  },
});
