import { useEffect, useState } from "preact/hooks";
import type { PhoneAttachState } from "../../../channels.js";
import { phoneKey } from "../../../phone-key.js";
import { ipcErrorMessage } from "../../shared/ipc-error.js";

/** Settings → Phone: applies at once, like Theme. Bean never edits ~/.ssh itself. */
export function PhoneSection() {
  const [state, setState] = useState<PhoneAttachState | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [text, setText] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => { window.bean.getPhoneAttach().then(setState, () => {}); }, []);

  const toggle = (on: boolean): void => {
    setError(undefined);
    window.bean.setPhoneAttach(on).then(setState, (err: unknown) => {
      setState((s) => s && { ...s }); // the box shows the saved choice again
      setError(`Couldn't save: ${ipcErrorMessage(err) ?? String(err)}`);
    });
  };
  const key = phoneKey(text);
  const copy = (): void => {
    if (!state || !key) return;
    navigator.clipboard.writeText(`${state.options} ${key}`).then(() => setCopied(true), () => {});
  };
  const alert = error ?? (state?.problem ? `Your phone can't connect: ${state.problem} Turn this off and on to try again.` : undefined);
  return (
    <section id="phone" class="bean-settings-card">
      <div class="bean-settings-card-header">PHONE</div>
      <div class="bean-settings-row">
        <span class="bean-settings-row-label">Phone</span>
        <div class="bean-settings-row-control">
          <label class="bean-chatops-row">
            <input type="checkbox" checked={state?.on ?? false} disabled={!state} onChange={(e) => toggle((e.target as HTMLInputElement).checked)} />
            <span class="bean-chatops-label">Allow my phone to connect</span>
          </label>
        </div>
      </div>
      {alert ? <div class="bean-settings-row"><span class="bean-dest-error" role="alert">{alert}</span></div> : null}
      {state?.on ? (
        <>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Phone's key</span>
            <div class="bean-settings-row-control">
              <input class="bean-input" type="text" aria-label="Phone's public key" spellcheck={false} value={text}
                placeholder="ecdsa-sha2-nistp256 AAAA…"
                onInput={(e) => { setText((e.target as HTMLInputElement).value); setCopied(false); }} />
              <button type="button" class="bean-btn bean-btn--ghost" disabled={!key} onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            </div>
          </div>
          <div class="bean-settings-row">
            {text.trim() && !key
              ? <span class="bean-dest-error" role="alert">That isn't a phone key. Paste only the key: ecdsa-sha2-nistp256 or ssh-ed25519, a space, then the long code.</span>
              : <span class="bean-routines-sink-hint">Add the copied line to ~/.ssh/authorized_keys on this Mac. Remote Login must be on in macOS (System Settings → General → Sharing).</span>}
          </div>
        </>
      ) : null}
    </section>
  );
}
