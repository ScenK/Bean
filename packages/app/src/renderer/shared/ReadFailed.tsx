// A core read that failed (#1533): the reason and a Retry, in place of a fake empty list or an endless
// "Loading…". `message` is shown as given (useCoreRead already strips the IPC wrapper).
export function ReadFailed({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div class="bean-status bean-status--error bean-read-failed" role="alert">
      {message}{" "}
      <button type="button" class="bean-btn bean-btn--ghost" onClick={retry}>Retry</button>
    </div>
  );
}
