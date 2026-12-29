// The iOS app's page: the desktop's preload, remote adapter and chat window in one browser bundle,
// written into the Xcode project (ios/Bean/Web, gitignored).
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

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
  }],
});

const css = ["src/renderer/theme.css", "src/renderer/orb.css", "src/renderer/shared.css", "node_modules/@xterm/xterm/css/xterm.css", "src/mobile/mobile.css"];
mkdirSync(out, { recursive: true });
writeFileSync(`${out}/app.css`, css.map((f) => readFileSync(f, "utf8")).join("\n"));
// The CSP: the page itself never talks to the network; everything goes through the native link.
writeFileSync(`${out}/index.html`, `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:" />
    <link rel="stylesheet" href="app.css" />
  </head>
  <body>
    <div id="root"></div>
    <script src="app.js"></script>
  </body>
</html>
`);
console.log(`app.js ${(metafile.outputs[Object.keys(metafile.outputs)[0]].bytes / 1024).toFixed(0)} KB → ${out}`);
