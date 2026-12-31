import type { Attachments } from "./attachments.js";
import { createRemoteListener, type RemoteDeps, type RemoteServer } from "./remote.js";

/** Told when devices are shut out; `wipe` = the person turned device access off, so what the devices registered goes too (#1978). Throws
 * when that couldn't be saved. */
export interface PushController { stop: (opts: { wipe: boolean }) => void }

export interface ShutdownOptions {
  /** Saves device access as off, on an explicit switch-off only: a bridge re-reads it as its socket closes, to tell "off" from "away". */
  persistOff?: () => Promise<void>;
  /** The person turned it off: what the devices registered for pushes goes. */
  wipe?: boolean;
}

/** The other devices' way in to the Mac app's core (#1977): on and off any number of times while this process runs. Every way out
 * (switched off, quit, update, lost lease) goes through `shutdown`, in one order. */
export function createRemoteAccess(deps: {
  held: () => boolean;
  attachments: Pick<Attachments, "releaseAll">;
  /** Ends the turns running in the devices' off-the-record chats. */
  endPrivateTurns: () => void;
  pushController: PushController;
}) {
  /** One more each time devices are shut out: what was let in before is over from then. */
  let epoch = 0;
  /** The `epoch` the listener was opened in. */
  let openedAt: number | undefined;
  let fenced: string | undefined;
  let listener: ReturnType<typeof createRemoteListener> | undefined;
  return {
    /** Devices may use this core now: false from the moment they are being shut out. */
    isOpen: (): boolean => openedAt === epoch && deps.held(),
    /** Nothing new is taken from devices while `why` is set, so nothing starts that a core switch would end unasked. */
    fence: (why: string | undefined): void => { fenced = why; },
    /** Lets devices in while this process holds the lease. The gate goes into the listener's `RemoteDeps`. */
    open: (listen: (gate: Required<Pick<RemoteDeps, "held" | "over" | "refusal">>) => Promise<RemoteServer>, onError: (err: Error) => void): void => {
      if (listener || !deps.held()) return;
      const mine = openedAt = epoch;
      const gate = { held: deps.held, over: () => epoch !== mine, refusal: () => fenced };
      listener = createRemoteListener({ held: deps.held, listen: () => listen(gate), onError });
      void listener.open();
    },
    /** Resolves to what couldn't be saved: the switch as off, or that the devices' registrations are gone. Without `persistOff` everyone is out before this returns, so a quit can call it. */
    shutdown: async (reason: string, opts: ShutdownOptions = {}): Promise<{ saveError?: Error; wipeError?: Error }> => {
      epoch++;
      let saveError: Error | undefined;
      if (opts.persistOff) {
        try { await opts.persistOff(); } catch (err) {
          saveError = err instanceof Error ? err : new Error(String(err));
          console.error(`bean: shutting devices out (${reason}): couldn't save it`, err);
        }
      }
      listener?.close();
      listener = undefined;
      deps.endPrivateTurns();
      deps.attachments.releaseAll();
      let wipeError: Error | undefined;
      try { deps.pushController.stop({ wipe: opts.wipe === true }); } catch (err) {
        wipeError = err instanceof Error ? err : new Error(String(err));
        console.error(`bean: shutting devices out (${reason}): couldn't forget the phones`, err);
      }
      return { ...(saveError ? { saveError } : {}), ...(wipeError ? { wipeError } : {}) };
    },
  };
}
