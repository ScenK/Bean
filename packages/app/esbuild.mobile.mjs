// The iOS app's page: the desktop's preload, remote adapter and chat window in one browser bundle,
// written into the Xcode project (ios/Bean/Web, gitignored). Nobody sees it (SwiftUI draws), so no CSS.
import { build } from "esbuild";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { mobileSwap } from "./mobile-swaps.mjs";

const out = resolve(process.argv[2] ?? "../../ios/Bean/Web");
const shim = { electron: "electron", "@bean/core": "core", "@bean/host": "host" };

const { metafile } = await build({
  entryPoints: ["src/mobile/index.ts"], outfile: `${out}/app.js`, metafile: true,
  bundle: true, platform: "browser", format: "iife", target: "safari18", minify: true, sourcemap: false,
  jsx: "automatic", jsxImportSource: "preact",
  plugins: [{
    name: "device-shims",
    // The bare package only: subpaths like @bean/core/models are browser-safe already.
    setup(b) { b.onResolve({ filter: /^(electron|@bean\/core|@bean\/host)$/ }, (a) => ({ path: resolve(`src/mobile/${shim[a.path]}.ts`) })); },
  }, {
    name: "native-screens",
    setup(b) { b.onResolve({ filter: /^\.\/\w+\.js$/ }, (a) => { const path = mobileSwap(a.path, a.importer); return path ? { path } : undefined; }); },
  }],
});

mkdirSync(out, { recursive: true });
rmSync(`${out}/app.css`, { force: true }); // an older build's
// The CSP: the page itself never talks to the network; everything goes through the native link.
writeFileSync(`${out}/index.html`, `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:" />
  </head>
  <body>
    <div id="root"></div>
    <script src="app.js"></script>
  </body>
</html>
`);
console.log(`app.js ${(metafile.outputs[Object.keys(metafile.outputs)[0]].bytes / 1024).toFixed(0)} KB → ${out}`);
