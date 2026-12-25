/** Chat was brought up by the shortcut or the menu bar (#1733): the shown chat's message box takes the
 * keyboard, unless a dialog is up, the terminal or the find bar has it, or the chat is read-only. */
export function focusComposer(): void {
  if (document.querySelector("dialog[open], .bean-memory-review")) return;
  if (document.activeElement?.closest(".bean-term, .bean-find")) return;
  document.querySelector<HTMLTextAreaElement>(".bean-chat:not([hidden]) textarea.bean-input--composer:not([readonly]):not(:disabled)")?.focus();
}
