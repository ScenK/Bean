import type { HeldChat } from "@bean/host";

const PLACES: Record<HeldChat["held"]["by"], string> = { mac: "your Mac", phone: "your phone", device: "another device" };

/** Why a chat is read-only here: the device that has it, and what keeps it there. `waiting` = it comes here by itself. */
export function heldText({ by, why }: HeldChat["held"], waiting = false): string {
  const at = PLACES[by];
  switch (why) {
    case "working": return waiting ? `Working on ${at}. The chat opens here when this turn ends.` : `Working on ${at}. Shown as last saved.`;
    case "draft": return `There's an unsent message in this chat on ${at}.`;
    case "card": return `You were editing a card in this chat on ${at}.`;
    case "terminal": return `This chat's terminal is running on ${at}.`;
    case "open": return `Open on ${at}.`;
  }
}
