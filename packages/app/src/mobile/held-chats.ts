/** The chats this page holds on `mac`'s core, remembered past its death. iOS kills an app without telling the
 * page, and a core without `chatThreadTake` keeps a vanished shell's chats for 30 minutes: Home would be "already
 * open". Releasing them stops the agents they started; a newer core hands them over instead. */
export function heldChats(store: Pick<Storage, "getItem" | "setItem">, mac: string) {
  const key = `bean.mounts:${mac}`;
  let stale: string[] = [];
  try {
    const saved: unknown = JSON.parse(store.getItem(key) ?? "[]");
    if (Array.isArray(saved)) stale = saved.filter((id) => typeof id === "string");
  } catch { /* nothing usable remembered */ }
  const save = (): void => store.setItem(key, JSON.stringify([...stale, ...mounts.keys()]));
  class Mounts extends Map<string, number> {
    override set(id: string, client: number): this { super.set(id, client); save(); return this; }
    override delete(id: string): boolean { const had = super.delete(id); save(); return had; }
  }
  const mounts: Map<string, number> = new Mounts();
  return {
    mounts,
    /** On every attach, before the page hears of it. A release that got no answer is tried again next time. */
    releaseStale: (release: (id: string) => Promise<unknown>): void => {
      for (const id of stale) release(id).then(() => { stale = stale.filter((s) => s !== id); save(); }, () => {});
    },
  };
}
