// Order matters: the "main process" first, then the bridge (window.bean), then the page that uses it.
import "./boot.js";
import "../preload.js";
import "../renderer/components/chat/index.js";
import "./library.js";
