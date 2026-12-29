// What the phone's SSH login runs (forced command, phone-key.ts): stdio to the desktop core's socket.
// Runs under Bean's own binary as plain Node (ELECTRON_RUN_AS_NODE), so the Mac needs no Node.
import { attachCommand } from "@bean/host";

process.exit(await attachCommand());
