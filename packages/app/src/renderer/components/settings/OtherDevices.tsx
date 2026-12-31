import { useEffect, useRef, useState } from "preact/hooks";
import type { DeviceKind } from "@bean/host";
import type { DeviceAccess } from "../../../channels.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { CopyButton } from "../../shared/CopyButton.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";

const POLL_MS = 5_000;
const KINDS: { value: DeviceKind; label: string }[] = [
  { value: "ios", label: "iPhone" }, { value: "ipad", label: "iPad" }, { value: "mac", label: "Mac" }, { value: "windows", label: "Windows" },
];
const time = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const andList = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "");

/** Settings → Other devices (#1977), on a Mac: which devices may use this Mac's Bean, and how to add one. */
/** `onServing`: whether this Mac serves them now. */
export function OtherDevices({ onServing }: { onServing: (on: boolean) => void }) {
  const core = useCoreStatus();
  if (core.kind === "none") return null;
  return (
    <section id="devices" class="bean-settings-card">
      <div class="bean-settings-card-header">OTHER DEVICES</div>
      {core.kind === "remote"
        ? <Hint>This Mac uses {core.host}'s Bean. Add {core.host} on your phone.</Hint>
        : <LocalDevices onServing={onServing} />}
    </section>
  );
}

const Hint = ({ children, role }: { children: preact.ComponentChildren; role?: "status" }) => (
  <div class="bean-settings-row"><span class="bean-routines-sink-hint" {...(role ? { role } : {})}>{children}</span></div>
);
const Problem = ({ text }: { text: string }) => <div class="bean-settings-row"><span class="bean-dest-error" role="alert">{text}</span></div>;

function LocalDevices({ onServing }: { onServing: (on: boolean) => void }) {
  const [s, setS] = useState<DeviceAccess | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const read = async (): Promise<DeviceAccess | undefined> => {
    const mine = ++seq.current;
    try {
      const next = await window.bean.deviceAccessStatus();
      if (mine !== seq.current) return next;
      setS(next);
      onServing(next.enabled && !next.blocked);
      setReadError(undefined);
      if (next.privateOn.length === 0) setAsking(false);
      return next;
    } catch (err) { if (mine === seq.current) setReadError(stripIpcPrefix(err)); return undefined; }
  };
  useEffect(() => {
    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => { seq.current++; clearInterval(timer); };
  }, []);

  const set = async (on: boolean): Promise<void> => {
    setAsking(false);
    setBusy(true);
    setError(undefined);
    try { setError((await window.bean.deviceAccessSet(on)).error); } catch (err) { setError(stripIpcPrefix(err)); }
    await read();
    setBusy(false);
  };
  /** Asks first when it ends a private chat, going by who has one now, not at the last poll. */
  const turnOff = async (shown: DeviceAccess): Promise<void> => {
    setBusy(true);
    const now = await read() ?? shown;
    setBusy(false);
    if (now.privateOn.length > 0) setAsking(true); else await set(false);
  };
  if (!s) return readError ? <Problem text={readError} /> : <Hint>Loading…</Hint>;
  const on = s.enabled && !s.blocked;
  return (
    <>
      <div class="bean-settings-row">
        <label class="bean-chatops-row">
          <input type="checkbox" checked={on} disabled={busy || s.blocked !== undefined} onChange={(e) => {
            const box = e.target as HTMLInputElement;
            if (box.checked) { void set(true); return; }
            box.checked = true; // until it is off
            void turnOff(s);
          }} />
          <span class="bean-chatops-label">Allow my other devices to connect</span>
        </label>
      </div>
      {s.blocked ? (
        <Hint>{s.blocked === "bean-core"
          ? "Another Bean on this Mac (bean-core) is serving your devices. This switch doesn't control it. Stop bean-core to disconnect them."
          : "Another Bean is using this Mac's data, so this switch is off here. Quit the other one, then reopen Bean."}</Hint>
      ) : null}
      {asking && on ? (
        <div class="bean-settings-row" role="alertdialog" aria-label="Turn off device access?">
          <span class="bean-routines-sink-hint">Turning this off ends {s.privateOn.length > 1 ? "private chats" : "a private chat"} on {andList(s.privateOn)}.</span>
          <span class="bean-dest-actions">
            <button type="button" class="bean-btn" autoFocus onClick={() => setAsking(false)}>Keep on</button>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void set(false)}>Turn off</button>
          </span>
        </div>
      ) : null}
      {error ?? readError ? <Problem text={(error ?? readError)!} /> : null}
      {on && s.problem ? <Problem text={`Devices can't connect: ${s.problem}`} /> : null}
      {on ? s.devices.map((d, i) => (
        <div key={i} class="bean-settings-row">
          <span class="bean-chatops-row">
            <span class={`bean-chatops-dot ${d.connected ? "bean-chatops-dot--running" : ""}`} />
            <span class="bean-chatops-label">{d.name} · {d.connected ? "connected" : d.leftAt === undefined ? "not connected" : `last connected ${time(d.leftAt)}`}</span>
          </span>
        </div>
      )) : null}
      {on ? <AddDevice s={s} /> : null}
    </>
  );
}

function AddDevice({ s }: { s: DeviceAccess }) {
  const [kind, setKind] = useState<DeviceKind>("ios");
  const [key, setKey] = useState("");
  const [made, setMade] = useState<{ command: string } | { error: string } | undefined>(undefined);
  const make = async (): Promise<void> => {
    try { setMade(await window.bean.devicePairingCommand(key, kind)); } catch (err) { setMade({ error: stripIpcPrefix(err) }); }
  };
  const row = (label: string, value: string) => (
    <div class="bean-settings-row">
      <span class="bean-settings-row-label">{label}</span>
      <span class="bean-settings-row-control">
        <span class="bean-dest-meta">{value}</span>
        <CopyButton text={value} label={`Copy ${label.toLowerCase()}`} class="bean-btn bean-btn--ghost">Copy</CopyButton>
      </span>
    </div>
  );
  return (
    <>
      {s.remoteLogin === "off" ? <Hint role="status">Remote Login is off. Turn it on in System Settings → General → Sharing.</Hint> : null}
      {s.remoteLogin === "unknown" ? <Hint role="status">Bean can't tell whether Remote Login is on. Check System Settings → General → Sharing.</Hint> : null}
      <div class="bean-settings-row">
        <span class="bean-settings-row-label">Add a device</span>
        <div class="bean-settings-segment" role="group" aria-label="Kind of device">
          {KINDS.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={kind === value} class={`bean-settings-segment-btn ${kind === value ? "bean-settings-segment-btn--active" : ""}`}
              onClick={() => { setKind(value); setMade(undefined); }}>{label}</button>
          ))}
        </div>
      </div>
      <div class="bean-settings-row">
        <input class="bean-input bean-dest-input" type="text" value={key} aria-label="The device's public key" placeholder="Paste the device's public key (ssh-ed25519 …)"
          spellcheck={false} onInput={(e) => { setKey((e.target as HTMLInputElement).value); setMade(undefined); }} />
        <button type="button" class="bean-btn" disabled={!key.trim() || !s.fingerprint} onClick={() => void make()}>Set up</button>
      </div>
      {made && "error" in made ? <Problem text={made.error} /> : null}
      {made && "command" in made ? (
        <div class="bean-settings-row">
          <span class="bean-dest-main">
            <span class="bean-routines-sink-hint">Run this once in Terminal on this Mac:</span>
            <code class="bean-cores-command bean-dest-meta">{made.command}</code>
          </span>
          <CopyButton text={made.command} label="Copy the command" class="bean-btn bean-btn--ghost">Copy</CopyButton>
        </div>
      ) : null}
      {row("Host", s.host)}
      {row("User", s.user)}
      {s.fingerprint ? row("Fingerprint", s.fingerprint) : <Hint>This Mac has no SSH host key yet. It gets one when Remote Login is turned on; then you can add a device.</Hint>}
      <Hint>Away from this network, the device needs a way to reach this Mac, such as Tailscale or a VPN.</Hint>
      <Hint>Lost a device? Remove its line from ~/.ssh/authorized_keys on this Mac. Turning this off disconnects every device.</Hint>
    </>
  );
}
