/** Asked before a run that also works on other things is stopped. */
export function StopConfirm({ others, off, keep, stop }: { others: readonly string[]; off: boolean; keep: () => void; stop: () => void }) {
  const says = `This run also works on ${others.join(", ")}.`;
  return (
    <div class="bean-desk-confirm" role="group" aria-label={says}>
      <span>{says}</span>
      <button type="button" class="bean-btn bean-btn--ghost" onClick={keep}>Keep it running</button>
      <button type="button" class="bean-btn" aria-disabled={off} onClick={() => { if (!off) stop(); }}>Stop all {others.length + 1}</button>
    </div>
  );
}
