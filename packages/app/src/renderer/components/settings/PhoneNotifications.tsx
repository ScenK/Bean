import { useEffect, useState } from "preact/hooks";
import type { PushStatus, PushTestResult } from "@bean/host";
import { useCapabilities } from "../../shared/capabilities.js";
import { useCoreRead } from "../../shared/core-read.js";
import { coreOffline, coreStatusNow } from "../../shared/core-status.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";

const POLL_MS = 5_000;
const phones = (n: number): string => `${n} ${n === 1 ? "phone" : "phones"}`;

export function pushLine({ key, phoneCount: n }: PushStatus): string {
  if (typeof key === "object") return `Can't use ~/.bean/apns.json: ${key.error}`;
  if (key === "missing") return n === 0 ? "Not set up." : `No Apple key · ${phones(n)} registered`;
  return n === 0 ? "No phones registered. Open Bean on your phone once." : `Ready to test · ${phones(n)}`;
}

/** Never "Delivered": Apple took it, and says no more. */
export function testLine({ sent, total, error }: PushTestResult): string {
  if (sent === 0) return `Not sent: ${error ?? "no phones registered"}`;
  return sent < total ? `Sent to ${sent} of ${total}: ${error}` : `Sent to ${phones(sent)}`;
}

/** Settings → Phone notifications (#1978): whether the core's pushes to the phones work, and a test. */
export function PhoneNotifications() {
  const caps = useCapabilities();
  const status = useCoreRead("pushStatus", () => window.bean.pushStatus());
  const [test, setTest] = useState<{ sending?: boolean; line?: string }>({});
  const { reload } = status;
  useEffect(() => {
    const timer = setInterval(() => { if (!coreOffline(coreStatusNow())) void reload(); }, POLL_MS);
    return () => clearInterval(timer);
  }, []);
  const send = async (): Promise<void> => {
    setTest({ sending: true });
    let line: string;
    try { line = testLine(await window.bean.pushTest()); } catch (err) { line = `Not sent: ${stripIpcPrefix(err)}`; }
    setTest({ line });
    await reload();
  };
  const s = status.state === "ready" ? status.value : undefined;
  const failed = s?.lastFailure;
  const problem = typeof s?.key === "object" || status.state === "error";
  return (
    <section id="phone-notifications" class="bean-settings-card">
      <div class="bean-settings-card-header">PHONE NOTIFICATIONS</div>
      <div class="bean-settings-row">
        <span class={problem ? "bean-dest-error" : "bean-routines-sink-hint"} role={problem ? "alert" : "status"}>
          {s ? pushLine(s) : status.state === "error" || status.state === "unsupported" ? status.message : "Loading…"}
        </span>
        {s?.key === "ready" && s.phoneCount > 0 && caps.support("pushTest") === "yes" ? (
          <button type="button" class="bean-btn" disabled={test.sending} onClick={() => void send()}>{test.sending ? "Sending…" : "Send test push"}</button>
        ) : null}
      </div>
      {test.line ? <div class="bean-settings-row"><span class="bean-routines-sink-hint" role="status">{test.line}</span></div> : null}
      {failed ? (
        <div class="bean-settings-row">
          <span class="bean-routines-sink-hint">
            Last push failed: {failed.reason} · {new Date(failed.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
          </span>
        </div>
      ) : null}
    </section>
  );
}
