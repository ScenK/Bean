import type { HeldChat } from "@bean/host";

const PLACES: Record<HeldChat["held"]["by"], string> = { mac: "your Mac", phone: "your phone", device: "another device" };

/** Why a chat is read-only here: the device that has it, and what keeps it there. */
export function heldText({ by, why }: HeldChat["held"]): string {
  const at = PLACES[by];
  switch (why) {
    case "working": return `Working on ${at}. Shown as last saved: what still runs reads as interrupted.`;
    case "draft": return `There's an unsent message in this chat on ${at}.`;
    case "card": return `A card in this chat is waiting for your answer on ${at}.`;
    case "unsaved": return `Open on ${at}, with newer replies that aren't saved yet. Open Bean there first.`;
    case "open": return `Open on ${at}.`;
  }
}
