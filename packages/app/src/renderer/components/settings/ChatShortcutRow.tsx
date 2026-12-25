import { useEffect, useState } from "preact/hooks";
import type { ChatShortcutState } from "../../../channels.js";
import { chatShortcutLabel, chatShortcutOf, chatShortcutPresets } from "../../../chat-shortcut.js";
import { ipcErrorMessage } from "../../shared/ipc-error.js";
import { SHELL_MAC } from "../../shared/mod-key.js";

const MODIFIER_KEYS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "CapsLock", "Fn"]);
const NEEDS = SHELL_MAC ? "⌘, ⌃ or ⌥" : "Ctrl or Alt";

/** Settings → Appearance → Open chat from anywhere (#1733): applies at once, like Theme. */
export function ChatShortcutRow() {
  const [state, setState] = useState<ChatShortcutState | undefined>(undefined);
  const [recording, setRecording] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  useEffect(() => { window.bean.getChatShortcut().then(setState, () => {}); }, []);

  const presets = chatShortcutPresets(SHELL_MAC);
  const choice = state?.choice ?? null;
  const custom = choice !== null && !presets.includes(choice);
  const name = (v: string): string => chatShortcutLabel(v, SHELL_MAC);

  const pick = (next: string | null): void => {
    setRecording(false);
    setProblem(undefined);
    window.bean.setChatShortcut(next).then((r) => {
      setState(r);
      if (r.refused && next !== null) setProblem(`${name(next)} couldn't be set up. Pick another combination.`);
    }, (err: unknown) => setProblem(`Couldn't save the shortcut: ${ipcErrorMessage(err) ?? String(err)}`));
  };
  // Bean lets go of its own shortcut while recording, so pressing the current one records it.
  const record = (on: boolean): void => {
    setRecording(on);
    setProblem(undefined);
    window.bean.recordChatShortcut(on);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (!recording) return;
    // A bare Tab leaves the field, which cancels.
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat || MODIFIER_KEYS.has(e.key)) return;
    if (e.key === "Escape") { record(false); return; }
    const next = chatShortcutOf(e, SHELL_MAC);
    if (next) pick(next);
    else setProblem(`Bean can't use that one. Press one key together with ${NEEDS}.`);
  };

  const option = (label: string, on: boolean, onClick: () => void) => (
    <button key={label} type="button" aria-pressed={on} onClick={onClick}
      class={`bean-settings-segment-btn ${on ? "bean-settings-segment-btn--active" : ""}`}>{label}</button>
  );
  const alert = problem ?? (state?.choice && !state.registered && !recording
    ? `${name(state.choice)} isn't available right now. Pick another combination.` : undefined);
  return (
    <>
      <div class="bean-settings-row bean-settings-shortcut">
        <span class="bean-settings-row-label">Open chat from anywhere</span>
        <div class="bean-settings-segment" role="group" aria-label="Open chat from anywhere">
          {option("Off", state !== undefined && choice === null && !recording, () => pick(null))}
          {presets.map((p) => option(name(p), choice === p && !recording, () => pick(p)))}
          <button type="button" aria-pressed={custom || recording}
            class={`bean-settings-segment-btn bean-settings-shortcut-custom ${custom || recording ? "bean-settings-segment-btn--active" : ""}`}
            title={custom ? "Record another combination" : undefined}
            onClick={() => record(!recording)}
            onKeyDown={onKeyDown}
            onBlur={() => { if (recording) record(false); }}>
            {recording ? "Press keys…" : custom ? name(choice) : "Custom…"}
          </button>
        </div>
      </div>
      {alert ? <div class="bean-settings-row"><span class="bean-dest-error" role="alert">{alert}</span></div>
        : recording ? (
          <div class="bean-settings-row">
            <span class="bean-routines-sink-hint" role="status">Press one key together with {NEEDS}. Esc cancels.</span>
          </div>
        ) : null}
    </>
  );
}
