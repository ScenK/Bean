import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { WorkQuestion } from "@bean/core";
import { answersOf, copyText, emptyDraft, isAnswered, isEmpty, lockedText, recommendedPicks, wasSent, type AnswerDraft, type Answers } from "./answers.js";

const NOTE_MAX = 4000; // the host's WORK_TEXT_MAX, for all texts and their "Question n: " together
/** What was picked and typed and not sent, by question, while the window is open. */
const drafts = new Map<string, AnswerDraft>();

/** It was settled some other way while the owner was filling it in. */
export const unsentDraft = ({ id, payload: { settled } }: WorkQuestion): boolean => {
  const draft = drafts.get(id);
  return settled !== undefined && draft !== undefined && !isEmpty(draft) && !wasSent(settled, answersOf(draft));
};

/** A sprout's questions, answered in Bean (#1791). Once they are settled it is locked and keeps what was typed. */
export function AnswerForm({ question: { id, payload: { questions, settled } }, off, say, send }: {
  question: WorkQuestion; off: boolean; say: (text: string) => void; send: (answers: Answers, sent: () => void) => Promise<void>;
}) {
  const [draft, setDraft] = useState(() => drafts.get(id) ?? emptyDraft(questions));
  const root = useRef<HTMLFormElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const locked = useRef<HTMLParagraphElement>(null);
  const isLocked = useRef(false);
  isLocked.current = settled !== undefined;
  // Its radios are disabled from here on, and would drop the focus.
  useLayoutEffect(() => { if (settled && root.current?.contains(document.activeElement)) locked.current?.focus(); }, [settled !== undefined]);
  useEffect(() => () => { if (isLocked.current) drafts.delete(id); }, []);

  const change = (next: AnswerDraft): void => { drafts.set(id, next); setDraft(next); };
  const pick = (i: number, to: number | null): void => change({ ...draft, picks: draft.picks.map((p, j) => (j === i ? to : p)) });
  const type = (i: number, text: string): void => change({ ...draft, texts: draft.texts.map((t, j) => (j === i ? text : t)) });
  const recommended = recommendedPicks(questions);
  const answers = answersOf(draft);
  const progress = `${questions.filter((_, i) => isAnswered(draft, i)).length} of ${questions.length} answered`;
  const submit = (): void => {
    if (off || settled) return;
    if (answers) { void send(answers, () => { drafts.delete(id); }); return; }
    say(`${progress}.`);
    const missing = root.current?.querySelectorAll("fieldset")[questions.findIndex((_, i) => !isAnswered(draft, i))];
    missing?.querySelector<HTMLElement>("textarea, input")?.focus();
  };

  return (
    <form ref={root} class="bean-work-answers" aria-label="Answers" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {questions.map((q, i) => {
        const option = (value: number | null, label: string, tag?: string) => (
          <label class="bean-work-option">
            <input type="radio" name={`${id}-${i}`} checked={draft.picks[i] === value} disabled={settled !== undefined} onChange={() => pick(i, value)} />
            <span>{label}{tag ? <small> {tag}</small> : null}</span>
          </label>
        );
        return (
          <fieldset key={i}>
            <legend>{questions.length > 1 ? `${i + 1}. ` : ""}{q.text}</legend>
            {q.options.map((o, j) => option(j, o, q.recommended === j ? "Recommended" : undefined))}
            {option(null, "Something else")}
            {draft.picks[i] === null ? (
              <textarea class="bean-input--boxed" rows={2} maxLength={Math.floor(NOTE_MAX / questions.length) - 16} aria-label={`Your answer: ${q.text}`} placeholder="What do you want instead?"
                readOnly={settled !== undefined} value={draft.texts[i]} onInput={(e) => type(i, e.currentTarget.value)} />
            ) : null}
          </fieldset>
        );
      })}
      {settled ? (
        <div class="bean-work-answers-foot">
          <p ref={locked} tabIndex={-1}>{lockedText(settled, new Date())}</p>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={() => { navigator.clipboard.writeText(copyText(questions, draft)).then(() => say("Copied your answers."), () => say("Couldn't copy your answers.")); }}>Copy my answers</button>
        </div>
      ) : (
        <div class="bean-work-answers-foot">
          <button ref={button} type="submit" class="bean-btn" aria-disabled={off || !answers}>Send answers</button>
          {recommended ? <button type="button" class="bean-btn bean-btn--ghost" onClick={() => { change({ ...draft, picks: recommended }); say("Filled in. Nothing is sent yet."); button.current?.focus(); }}>Use all recommended</button> : null}
          {answers ? null : <span class="bean-desk-dim">{progress}</span>}
        </div>
      )}
    </form>
  );
}
