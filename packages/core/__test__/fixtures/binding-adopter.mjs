// A second process adopting a Discord thread through the real conversation-bindings source (Node
// strips the types; the hook maps the source's `.js` imports to their `.ts` files).
//   <dbFile> <conversationId> <ownerId> <desktopId>  — prints the adopted binding as JSON
import { registerHooks } from "node:module";

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (err) {
      if (spec.startsWith(".") && spec.endsWith(".js")) return next(`${spec.slice(0, -3)}.ts`, ctx);
      throw err;
    }
  },
});
const { adoptBinding } = await import("../../src/conversation-bindings.ts");
const [file, conversationId, ownerId, desktopId] = process.argv.slice(2);
process.stdout.write(JSON.stringify(adoptBinding(file, "discord", conversationId, ownerId, desktopId) ?? null));
