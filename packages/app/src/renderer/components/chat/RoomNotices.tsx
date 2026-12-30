import type { RoomDeleted, RoomMeta } from "@bean/host";
import type { ChatItem } from "../../shared/chat-types.js";
import { coreStatusNow } from "../../shared/core-status.js";

/** What a core-owned chat (#1890) has to say above its composer: it can't be read, another Bean may own it, or it isn't saved. */
export function RoomNotices({ meta, offline, onRetrySave }: { meta: RoomMeta; offline: boolean; onRetrySave: () => void }) {
  return (
    <>
      {meta.unreadable ? <div class="bean-status bean-status--error bean-chat-unreadable" role="alert">This chat couldn't be read</div>
        : meta.readOnly ? <div class="bean-status bean-status--info bean-chat-readonly">Another Bean may still be running this chat's data, so it's read-only for now.</div> : null}
      {meta.saveError !== undefined ? (
        <div class="bean-status bean-status--error bean-chat-save-error" role="alert">
          Couldn't save this chat: {meta.saveError}{" · "}
          <button type="button" class="bean-status-action" disabled={offline} onClick={onRetrySave}>Try again</button>
        </div>
      ) : null}
    </>
  );
}

/** A row of a kind this Bean doesn't know, from a newer core: what it says, and nothing to press. */
export function UnknownRow({ row }: { row: ChatItem }) {
  const { fallbackText, state } = row as unknown as { fallbackText?: string; state?: unknown };
  const core = coreStatusNow();
  return (
    <div class="bean-status bean-status--info bean-chat-unknown-row">
      {fallbackText ? <div>{fallbackText}</div> : null}
      <div>Update Bean on this device{state === "pending" ? ` · Answer it on ${core.kind === "remote" ? core.host : "your Mac"}` : ""}</div>
    </div>
  );
}

export const goneText = ({ reason, device }: Pick<RoomDeleted, "reason" | "device">): string =>
  `${reason === "private" ? "Went off the record" : "Deleted"}${device ? ` on ${device}` : ""}`;
