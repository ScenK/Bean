import { useEffect, useRef, useState } from "preact/hooks";
import type { Project } from "@bean/core";
import type { ChannelScopeView } from "@bean/host";

// Settings → ChatOps → Channel projects (#1255): which registered projects each Discord/Teams
// channel exposes to its admins. Both calls are remote-safe, so this works on an SSH core too; a
// tick writes bean.db at once and the running bots read it on their next turn. Channel names are
// untrusted display data (text nodes only).

const keyOf = (s: ChannelScopeView): string => `${s.surface}:${s.scopeId}`;

export function ChannelProjectsList() {
  const [scopes, setScopes] = useState<ChannelScopeView[] | undefined>(undefined);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<{ key: string; text: string } | undefined>(undefined);
  // One save at a time: each sends a scope's whole list, so overlapping saves built from the same
  // stale row would land out of order and could re-grant a project just unticked.
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void Promise.all([
      window.bean.channelProjectsList().catch(() => []),
      window.bean.listProjects().catch(() => []),
    ]).then(([s, p]) => { setScopes(s); setProjects(p); });
  }, []);

  if (!scopes) return null;
  if (!scopes.length) {
    return <div class="bean-dest-empty">No channels yet. Mention Bean in a Discord channel or Teams chat once and it shows up here.</div>;
  }
  if (!projects.length) return <div class="bean-dest-empty">No projects registered yet — add one in Projects to expose it to a channel.</div>;

  const toggle = async (s: ChannelScopeView, path: string, on: boolean): Promise<void> => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    const next = on ? [...s.projectPaths, path] : s.projectPaths.filter((p) => p !== path);
    try {
      setScopes(await window.bean.channelProjectsSet(s.surface, s.scopeId, next));
      setError(undefined);
    } catch (err) {
      setError({ key: keyOf(s), text: err instanceof Error ? err.message : String(err) });
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <div class="bean-dest">
      <div class="bean-dest-group">Admins in a channel can run tasks only in the projects ticked for it</div>
      {scopes.map((s) => (
        <div key={keyOf(s)} class="bean-settings-row bean-dest-row" data-channel-scope={keyOf(s)}>
          <div class="bean-dest-main">
            <div class="bean-dest-title">{s.label}</div>
            <div class="bean-dest-meta">{s.detail}</div>
            <div class="bean-channel-projects">
              {projects.map((p) => (
                <label key={p.path} class="bean-chatops-row" title={p.path}>
                  <input
                    type="checkbox"
                    checked={s.projectPaths.includes(p.path)}
                    disabled={busy}
                    onChange={(e) => void toggle(s, p.path, (e.target as HTMLInputElement).checked)}
                  />
                  <span class="bean-chatops-label">{p.name}</span>
                </label>
              ))}
            </div>
            {error?.key === keyOf(s) && <div class="bean-dest-error" role="alert">{error.text}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}
