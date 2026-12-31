import { useEffect, useRef, useState } from "preact/hooks";
import type { CliName, Proactivity } from "@bean/core";
import type { ConfigUpdate, ConfigView } from "../../../channels.js";
import type { Theme } from "../../../channels.js";
import type { ChatopsBot, ChatopsState, SinkRecipients } from "@bean/host";
import { PanelHeader } from "../../shared/Panel.js";
import { ChannelProjectsList } from "./ChannelProjectsList.js";
import { ChatShortcutRow } from "./ChatShortcutRow.js";
import { DestinationsList } from "./DestinationsList.js";
import { OtherDevices } from "./OtherDevices.js";
import { PhoneNotifications } from "./PhoneNotifications.js";
import { SHELL_MAC } from "../../shared/mod-key.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreOffline, coreStatusNow } from "../../shared/core-status.js";
import { useOnAttached } from "../../shared/core-read.js";
import { stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";
import { ReadFailed } from "../../shared/ReadFailed.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { dmProblem } from "../routines/chat-sinks.js";

type SaveState = "idle" | "saving" | "saved" | "error";

const PATH_LABELS: { key: keyof ConfigView["paths"]; label: string }[] = [
  { key: "config", label: "Config" },
  { key: "skills", label: "Skills" },
  { key: "projects", label: "Projects" },
  { key: "persona", label: "Persona" },
];

// The proactivity dial (#1158): how often Bean checks in on its own (mirrors core `PULSE_POST_COOLDOWN_MINUTES`).
const PROACTIVITY_OPTIONS: { value: Proactivity; label: string }[] = [
  { value: "off", label: "Only when you ask" },
  { value: "low", label: "Now and then (at most every 2h)" },
  { value: "medium", label: "Keeps you posted (at most every 30m)" },
  { value: "high", label: "Active (at most every 15m)" },
];

const CHATOPS_BOTS: { key: ChatopsBot; label: string }[] = [
  { key: "discord", label: "Discord" },
  { key: "teams", label: "Teams" },
];

const SECTIONS = [
  { id: "model", label: "Model" },
  { id: "apps", label: "Apps" },
  { id: "chatbots", label: "Chat bots" },
  ...(SHELL_MAC ? [{ id: "devices", label: "Other devices" }] : []),
  { id: "destinations", label: "Destinations" },
  { id: "channel-projects", label: "Channel projects" },
  { id: "appearance", label: "Appearance" },
  { id: "data", label: "Data" },
];

// The Azure Bot messaging endpoint for a self-hosted Teams tunnel — the bot is the only place
// this URL exists, so it has to be readable (and copyable) here.
function EndpointRow({ endpoint }: { endpoint: string }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    navigator.clipboard.writeText(endpoint).then(() => setCopied(true), () => {});
  };
  return (
    <div class="bean-settings-row" title="Paste into Azure Bot → Configuration → Messaging endpoint">
      <span class="bean-chatops-label">Messaging endpoint: {endpoint}</span>
      <button type="button" class="bean-btn bean-btn--ghost" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}

/** The form's saveable fields, as Save would send them — compared with what the core last gave. */
interface Form {
  model: string; delegateCli: string; disabledClis: string[]; webSearch: boolean; autoMemory: boolean;
  proactivity: Proactivity; gitName: string; gitEmail: string; terminalApp: string; editorApp: string; systemControls: boolean;
}
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(Array.isArray(a) ? [...a].sort() : a) === JSON.stringify(Array.isArray(b) ? [...b].sort() : b);

export function SettingsWindow() {
  const [theme, setTheme] = useState<Theme>("hearth");
  const [apiKey, setApiKey] = useState("");
  // Sent only once edited (#812): a save is a patch, and a remote core never sends its key here.
  const [apiKeyEdited, setApiKeyEdited] = useState(false);
  const [apiKeySet, setApiKeySet] = useState(false);
  const caps = useCapabilities();
  const handoff = caps.has("terminalHandoff");
  // System controls drive the core's machine: offered only when that machine is a Mac, and not another Mac's app (#1977).
  const macCore = caps.platform === "darwin" && !caps.app;
  const [model, setModel] = useState("");
  const [terminalApp, setTerminalApp] = useState("");
  const [editorApp, setEditorApp] = useState("");
  const [delegateCli, setDelegateCli] = useState("");
  const [systemControls, setSystemControls] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [autoMemory, setAutoMemory] = useState(true);
  // Whether the owner DMs check-ins are copied to (#1184) can be reached; undefined over SSH (not a
  // remote op), so no hint there.
  const [recipients, setRecipients] = useState<SinkRecipients | undefined>(undefined);
  const beanName = usePersonaName();
  const [proactivity, setProactivity] = useState<Proactivity>("medium");
  const [gitName, setGitName] = useState("");
  const [gitEmail, setGitEmail] = useState("");
  const [detectedClis, setDetectedClis] = useState<CliName[]>([]);
  const [disabledClis, setDisabledClis] = useState<string[]>([]);
  const [paths, setPaths] = useState<ConfigView["paths"] | undefined>(undefined);
  const [save, setSave] = useState<SaveState>("idle");
  const [error, setError] = useState<string | undefined>(undefined);
  const [activeSection, setActiveSection] = useState("model");
  // Unknown until the core answers (#1533): never shown as "stopped" on a failed read.
  const [chatops, setChatops] = useState<Partial<Record<ChatopsBot, ChatopsState>>>({});
  // A Start/Stop in flight, and the last one's refusal (#1538): the click settles once the core saved it.
  const [botBusy, setBotBusy] = useState<Partial<Record<ChatopsBot, boolean>>>({});
  const [botError, setBotError] = useState<Partial<Record<ChatopsBot, string>>>({});

  // A chatops error (e.g. "not built") stays informative for a few seconds, then clears itself
  // so a stale row doesn't sit red forever — the underlying process state is already gone by then.
  // Guards on the exact error value so a fresher error that arrives before the timeout fires
  // isn't clobbered by a stale clear.
  const scheduleErrorClear = (bot: ChatopsBot, err: string): void => {
    setTimeout(() => {
      setChatops((prev) => {
        const cur = prev[bot];
        return cur?.error === err ? { ...prev, [bot]: { ...cur, error: undefined } } : prev;
      });
    }, 3000);
  };

  // Save stays off until the config loaded (#812): a remote core that was reconnecting when this window
  // opened would otherwise get the form's blanks saved over its model and settings. A failed read says
  // so with Retry (#1533); a reattach reads again only while nothing here is edited — the one place
  // Settings re-reads its config, so a reconnect never wipes an edit.
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const base = useRef<Form | undefined>(undefined);
  const form: Form = {
    model: model.trim(), delegateCli, disabledClis, webSearch, autoMemory, proactivity,
    gitName: gitName.trim(), gitEmail: gitEmail.trim(), terminalApp: terminalApp.trim(), editorApp: editorApp.trim(), systemControls,
  };
  // Only what this window shows and what changed since the core's answer: a hidden field, an untouched
  // key and a field edited on the core meanwhile all keep their saved value.
  const shown = (k: keyof Form): boolean =>
    (k === "terminalApp" || k === "editorApp" ? handoff : k === "systemControls" ? macCore : true);
  const changedKeys = (Object.keys(form) as (keyof Form)[]).filter((k) => shown(k) && !same(form[k], base.current?.[k]));
  // Nothing loaded yet = nothing to keep: the form only shows defaults until the core answers.
  const dirty = base.current !== undefined && (apiKeyEdited || changedKeys.length > 0);

  const loadConfig = (): void => {
    window.bean.detectedClis().then(setDetectedClis, () => {});
    window.bean.routinesSinkRecipients().then(setRecipients, () => {});
    window.bean.getConfig().then((c: ConfigView) => {
      if (dirtyNow.current) return; // edited while this read was out: the edits win (Save patches them)
      setApiKey(c.openaiApiKey);
      setApiKeySet(c.apiKeySet);
      setApiKeyEdited(false);
      const next: Form = {
        model: c.model.trim(), delegateCli: c.delegateCli, disabledClis: c.disabledClis, webSearch: c.webSearch,
        autoMemory: c.autoMemory,
        // An older core has no dial (or identity fields): keep the default shown; never sent unless picked.
        proactivity: c.proactivity ?? "medium", gitName: (c.gitName ?? "").trim(), gitEmail: (c.gitEmail ?? "").trim(),
        terminalApp: c.terminalApp.trim(), editorApp: c.editorApp.trim(), systemControls: c.systemControls,
      };
      base.current = next;
      setModel(next.model);
      setTerminalApp(next.terminalApp);
      setEditorApp(next.editorApp);
      setDelegateCli(next.delegateCli);
      setSystemControls(next.systemControls);
      setWebSearch(next.webSearch);
      setAutoMemory(next.autoMemory);
      setGitName(next.gitName);
      setGitEmail(next.gitEmail);
      setDisabledClis(next.disabledClis);
      setProactivity(next.proactivity);
      setPaths(c.paths);
      setLoadError(undefined);
      setLoaded(true);
    }, (err: unknown) => {
      setLoadError(stripIpcPrefix(err));
    });
  };
  const loadChatops = (): void => {
    window.bean.chatopsStatus().then((status) => {
      setChatops(status);
      (Object.keys(status) as ChatopsBot[]).forEach((bot) => { if (status[bot].error) scheduleErrorClear(bot, status[bot].error!); });
    }, () => {}); // stays "unknown"
  };
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  useEffect(() => { if (!coreOffline(coreStatusNow())) loadConfig(); }, []);
  useOnAttached(() => {
    if (!dirtyNow.current) loadConfig();
    loadChatops();
  });

  useEffect(() => {
    window.bean.getTheme().then(setTheme, () => {});
    window.bean.onThemeChanged(setTheme);
    loadChatops();
    window.bean.onChatopsEvent((e) => {
      setChatops((prev) => ({ ...prev, [e.bot]: { running: e.running, enabled: e.enabled, error: e.error, endpoint: e.endpoint } }));
      if (e.error) scheduleErrorClear(e.bot, e.error);
    });
  }, []);

  const [serving, setServing] = useState(false);
  // Start/Stop only where the core runs it (#1533): a click that would be refused says why instead.
  const botsSupported = caps.support("chatopsStart") === "yes";
  // The process outcome still arrives as chatops events; the invoke reports a refusal or a failed save.
  const toggleBot = (bot: ChatopsBot, enabled: boolean): void => {
    setBotBusy((p) => ({ ...p, [bot]: true }));
    setBotError((p) => ({ ...p, [bot]: undefined }));
    (enabled ? window.bean.chatopsStop(bot) : window.bean.chatopsStart(bot))
      .catch((err: unknown) => setBotError((p) => ({ ...p, [bot]: stripIpcPrefix(err) })))
      .finally(() => {
        setBotBusy((p) => ({ ...p, [bot]: false }));
        loadChatops();
      });
  };

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  const onSave = async (): Promise<void> => {
    if (!loaded) return;
    setSave("saving");
    setError(undefined);
    try {
      const sent = { ...form };
      const patch: ConfigUpdate = {
        ...Object.fromEntries(changedKeys.map((k) => [k, sent[k]])),
        ...(apiKeyEdited ? { openaiApiKey: apiKey.trim() } : {}),
      };
      await window.bean.saveConfig(patch);
      base.current = { ...base.current!, ...Object.fromEntries(changedKeys.map((k) => [k, sent[k]])) };
      if (apiKeyEdited) { setApiKeySet(apiKey.trim() !== ""); setApiKeyEdited(false); }
      setSave("saved");
    } catch (err) {
      setSave("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const browseTerminalApp = async (): Promise<void> => {
    const path = await window.bean.pickTerminalApp();
    if (path) { setTerminalApp(path); setSave("idle"); }
  };

  const browseEditorApp = async (): Promise<void> => {
    const path = await window.bean.pickEditorApp();
    if (path) { setEditorApp(path); setSave("idle"); }
  };

  const jumpTo = (id: string): void => {
    setActiveSection(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const runningCount = CHATOPS_BOTS.filter(({ key }) => chatops[key]?.running).length;
  const enabledClis = detectedClis.filter((c) => !disabledClis.includes(c));

  return (
    <div class="bean-dashboard">
      <div class="bean-settings-jumpbar">
        {SECTIONS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            class={`bean-settings-tab ${activeSection === id ? "bean-settings-tab--active" : ""}`}
            onClick={() => jumpTo(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div class="bean-settings">
        {/* The config fields wait for the core's first answer: an edit typed before it would be overwritten. */}
        <fieldset class="bean-settings-config" disabled={!loaded}>
        <section id="model" class="bean-settings-card">
          <div class="bean-settings-card-header">MODEL</div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">OpenAI API key</span>
            <div class="bean-settings-row-control">
              <input
                class="bean-input bean-input--compact"
                type="password"
                value={apiKey}
                placeholder={apiKeySet && !apiKey ? `Saved on ${caps.host ?? "the core"} — type to replace` : "sk-…"}
                onInput={(e) => { setApiKey((e.target as HTMLInputElement).value); setApiKeyEdited(true); setSave("idle"); }}
              />
            </div>
          </div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Model name</span>
            <div class="bean-settings-row-control">
              <input
                class="bean-input"
                type="text"
                value={model}
                placeholder="gpt-4o-mini"
                onInput={(e) => { setModel((e.target as HTMLInputElement).value); setSave("idle"); }}
              />
            </div>
          </div>
          {detectedClis.length > 0 && (
            <div class="bean-settings-row">
              <span class="bean-settings-row-label">CLIs</span>
              <div class="bean-settings-row-control">
                {detectedClis.map((c) => (
                  <label key={c} class="bean-chatops-row" title="Unchecked CLIs disappear from every launch and delegate picker.">
                    <input
                      type="checkbox"
                      checked={!disabledClis.includes(c)}
                      onChange={(e) => {
                        const on = (e.target as HTMLInputElement).checked;
                        setDisabledClis((prev) => (on ? prev.filter((x) => x !== c) : [...prev, c]));
                        setSave("idle");
                      }}
                    />
                    <span class="bean-chatops-label">{c}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Delegate CLI</span>
            <div class="bean-settings-row-control">
              <select
                class="bean-input"
                value={delegateCli}
                onChange={(e) => { setDelegateCli((e.target as HTMLSelectElement).value); setSave("idle"); }}
              >
                <option value="">Auto (first enabled{enabledClis[0] ? `: ${enabledClis[0]}` : ""})</option>
                {enabledClis.map((c) => <option key={c} value={c}>{c}</option>)}
                {/* A saved CLI that's undetected or unchecked still shows, so the select never claims "Auto" over it. */}
                {delegateCli && !(enabledClis as string[]).includes(delegateCli) && (
                  <option value={delegateCli} disabled>{delegateCli} (not available, using Auto)</option>
                )}
              </select>
            </div>
          </div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Commit as</span>
            <div class="bean-settings-row-control" title="Author, committer and Co-Authored-By trailer of commits made by Bean's delegates and live sessions. Takes effect on the next run.">
              <input
                class="bean-input"
                type="text"
                value={gitName}
                placeholder="Bean"
                onInput={(e) => { setGitName((e.target as HTMLInputElement).value); setSave("idle"); }}
              />
              <input
                class="bean-input"
                type="email"
                value={gitEmail}
                placeholder="bean@localhost"
                onInput={(e) => { setGitEmail((e.target as HTMLInputElement).value); setSave("idle"); }}
              />
            </div>
          </div>
        </section>

        <section id="apps" class="bean-settings-card">
          <div class="bean-settings-card-header">APPS</div>
          {handoff ? <div class="bean-settings-row">
            <span class="bean-settings-row-label">Terminal</span>
            <div class="bean-settings-row-control">
              <input
                class="bean-input"
                type="text"
                value={terminalApp}
                placeholder="System Default"
                onInput={(e) => { setTerminalApp((e.target as HTMLInputElement).value); setSave("idle"); }}
              />
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void browseTerminalApp()}>Browse…</button>
            </div>
          </div> : null}
          {macCore ? <div class="bean-settings-row">
            <span class="bean-settings-row-label">System controls</span>
            <div class="bean-settings-row-control">
              <label class="bean-chatops-row" title={`Lets ${beanName}'s chat set volume, control music, and launch/quit apps on ${caps.host ?? "this Mac"} via a fixed set of macOS commands.`}>
                <input
                  type="checkbox"
                  checked={systemControls}
                  onChange={(e) => { setSystemControls((e.target as HTMLInputElement).checked); setSave("idle"); }}
                />
                <span class="bean-chatops-label">Allow volume / media / app control {caps.host ? `on ${caps.host} ` : ""}from chat</span>
              </label>
            </div>
          </div> : null}
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Web search</span>
            <div class="bean-settings-row-control">
              <label class="bean-chatops-row" title={`Lets ${beanName}'s chat (desktop, Discord, Teams) search the public web for news, docs, and releases. Your own repos, tickets, and mail still go to a delegated agent. Each search is billed by OpenAI.`}>
                <input
                  type="checkbox"
                  checked={webSearch}
                  onChange={(e) => { setWebSearch((e.target as HTMLInputElement).checked); setSave("idle"); }}
                />
                <span class="bean-chatops-label">Allow public web search from chat</span>
              </label>
            </div>
          </div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Memory</span>
            <div class="bean-settings-row-control">
              <label class="bean-chatops-row" title={`When a desktop chat closes, ${beanName} saves durable facts you told it (undo them in Persona) and periodically tidies its memory. Off: ${beanName} only remembers or forgets when you ask.`}>
                <input
                  type="checkbox"
                  checked={autoMemory}
                  onChange={(e) => { setAutoMemory((e.target as HTMLInputElement).checked); setSave("idle"); }}
                />
                <span class="bean-chatops-label">Remember things automatically</span>
              </label>
            </div>
          </div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Check-ins</span>
            <div class="bean-settings-row-control bean-settings-proactivity" title={`How often ${beanName} checks in on its own in your chat, from what your opted-in sprouts find. At every level but Off, today's schedule overview and a heads-up 10 minutes before each meeting arrive on time — overnight too for meetings you accepted or organize.`}>
              <select
                class="bean-input"
                value={proactivity}
                onChange={(e) => { setProactivity((e.target as HTMLSelectElement).value as Proactivity); setSave("idle"); }}
              >
                {PROACTIVITY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <span class="bean-routines-sink-hint">Meeting heads-ups arrive on time; other check-ins stay quiet 10 PM–7 AM.</span>
            </div>
          </div>
          {handoff ? <div class="bean-settings-row">
            <span class="bean-settings-row-label">Editor</span>
            <div class="bean-settings-row-control">
              <input
                class="bean-input"
                type="text"
                value={editorApp}
                placeholder="Not set — required for Open in Editor"
                onInput={(e) => { setEditorApp((e.target as HTMLInputElement).value); setSave("idle"); }}
              />
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void browseEditorApp()}>Browse…</button>
            </div>
          </div> : null}
        </section>

        </fieldset>

        <section id="chatbots" class="bean-settings-card">
          <div class="bean-settings-card-header">
            <span>CHAT BOTS</span>
            <span>{runningCount} of {CHATOPS_BOTS.length} running</span>
          </div>
          {CHATOPS_BOTS.map(({ key, label }) => {
            const s = chatops[key];
            const dotClass = s?.running ? "bean-chatops-dot--running" : s?.error ? "bean-chatops-dot--error" : "";
            return [
              <div key={key} class="bean-settings-row" title={s?.error}>
                <span class="bean-chatops-row">
                  <span class={`bean-chatops-dot ${dotClass}`} />
                  <span class={`bean-chatops-label ${s?.error ? "bean-chatops-label-error" : ""}`}>
                    {label}{!s ? " — unknown" : s.running ? " — running" : s.error ? ` — ${s.error}` : " — stopped"}
                  </span>
                </span>
                {/* Follows `enabled`, not `running`: while a crashed bot is retrying (or has given
                    up) it's still switched on, and Stop is the only way to clear that intent so it
                    doesn't autostart again next launch. */}
                <button
                  type="button"
                  class="bean-btn bean-btn--ghost"
                  disabled={!botsSupported || !s || botBusy[key] === true}
                  title={botsSupported ? undefined : unsupportedCopy(caps)}
                  onClick={() => { if (s) toggleBot(key, s.enabled); }}
                >
                  {s?.enabled ? "Stop" : "Start"}
                </button>
              </div>,
              !botsSupported && caps.support("chatopsStart") === "no" && key === CHATOPS_BOTS[0]!.key ? (
                <div key="bots-unsupported" class="bean-settings-row">
                  <span class="bean-routines-sink-hint">{unsupportedCopy(caps)}</span>
                </div>
              ) : null,
              botError[key] ? (
                <div key={`${key}-toggle-error`} class="bean-settings-row">
                  <span class="bean-dest-error" role="alert">{botError[key]}</span>
                </div>
              ) : null,
              s?.running && s.endpoint ? <EndpointRow key={`${key}-endpoint`} endpoint={s.endpoint} /> : null,
              recipients && dmProblem(key, recipients) ? (
                <div key={`${key}-home-dm`} class="bean-settings-row bean-settings-home-dm">
                  <span class="bean-routines-sink-hint bean-settings-home-dm-hint">
                    Your chat with {beanName} can't reach your {label} DM yet: {dmProblem(key, recipients)}
                  </span>
                </div>
              ) : null,
            ];
          })}
        </section>

        {SHELL_MAC ? <OtherDevices onServing={setServing} /> : null}
        {/* A remote core serves devices as long as it is up; this Mac's own only while its switch is on. */}
        {(caps.host !== undefined || serving) && caps.support("pushStatus") === "yes" ? <PhoneNotifications /> : null}

        <section id="destinations" class="bean-settings-card">
          <div class="bean-settings-card-header">DESTINATIONS</div>
          <DestinationsList />
        </section>

        <section id="channel-projects" class="bean-settings-card">
          <div class="bean-settings-card-header">CHANNEL PROJECTS</div>
          <ChannelProjectsList />
        </section>

        <section id="appearance" class="bean-settings-card">
          <div class="bean-settings-card-header">APPEARANCE</div>
          <div class="bean-settings-row">
            <span class="bean-settings-row-label">Theme</span>
            <div class="bean-settings-segment">
              <button
                type="button"
                class={`bean-settings-segment-btn ${theme === "hearth" ? "bean-settings-segment-btn--active" : ""}`}
                onClick={() => void window.bean.setTheme("hearth")}
              >
                Hearth
              </button>
              <button
                type="button"
                class={`bean-settings-segment-btn ${theme === "graphite" ? "bean-settings-segment-btn--active" : ""}`}
                onClick={() => void window.bean.setTheme("graphite")}
              >
                Graphite
              </button>
            </div>
          </div>
          <ChatShortcutRow />
        </section>

        <section id="data" class="bean-settings-card">
          <div class="bean-settings-card-header">
            <span>DATA</span>
            <span>{caps.host ? `~/.bean on ${caps.host}` : "~/.bean"}</span>
          </div>
          <div class="bean-paths" style={{ padding: "10px 14px" }}>
            {paths
              ? PATH_LABELS.map(({ key, label }) => (
                  <div key={key} class="bean-path-row">
                    <span class="bean-path-label">{label}</span>
                    <span class="bean-path-value">{paths[key]}</span>
                  </div>
                ))
              : <div class="bean-path-row">{loadError ? "Unavailable" : "Loading…"}</div>}
          </div>
        </section>
      </div>

      <div class="bean-settings-footer">
        {error ? <div class="bean-persona-error">Save failed: {error}</div>
          : loadError && !loaded ? <ReadFailed message={`Couldn't reach ${caps.host ?? "the core"}: ${loadError}`} retry={loadConfig} /> : <div />}
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={!loaded || save === "saving"} onClick={() => void onSave()}>
            {!loaded ? (loadError ? "Save" : "Loading…") : save === "saving" ? "Saving…" : save === "saved" ? "Saved ✓" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}
