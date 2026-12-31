import { runAttach } from "./attach-bridge.js";

// Entry of dist/attach.cjs, run by the app's own binary with ELECTRON_RUN_AS_NODE=1 (phone-key.ts writes that command). CommonJS: no top-level await.
void runAttach(process.argv.slice(2)).then((code) => process.exit(code), (err: unknown) => {
  console.error(err);
  process.exit(77);
});
