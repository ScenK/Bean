import { useEffect, useState } from "preact/hooks";
import type { WorkFile } from "@bean/core";
import { useCapabilities } from "../../shared/capabilities.js";
import { Markdown } from "../../shared/Markdown.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { sizeText } from "./work-page.js";

type Loaded = { url: string } | { text: string } | "loading" | "missing" | "failed";

/** One file of a work, read when it shows: a video, an image or a Markdown report. */
export function FileView({ workId, file }: { workId: string; file: WorkFile }) {
  const [got, setGot] = useState<Loaded>("loading");
  const [tries, setTries] = useState(0);
  const word = file.kind === "md" ? "report" : file.kind === "mp4" || file.kind === "webm" ? "video" : "image";
  useEffect(() => {
    let on = true;
    let url: string | undefined;
    setGot("loading");
    window.bean.workFile(workId, file.id).then((f) => {
      if (!on) return;
      if ("missing" in f) { setGot("missing"); return; }
      const bytes = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
      if (word === "report") { setGot({ text: new TextDecoder().decode(bytes) }); return; }
      url = URL.createObjectURL(new Blob([bytes], { type: f.mime }));
      setGot({ url });
    }).catch(() => { if (on) setGot("failed"); });
    return () => { on = false; if (url) URL.revokeObjectURL(url); };
  }, [file.id, tries]);

  if (got === "missing") return <p class="bean-work-file-state">File missing: {file.name}</p>;
  if (got === "loading") return <p class={`bean-work-file-state${word === "report" ? "" : " bean-work-file-state--media"}`}>Loading {word} ({sizeText(file.bytes)})…</p>;
  if (got === "failed") {
    return <p class="bean-work-file-state">Couldn&apos;t load it: {file.name} <button type="button" class="bean-desk-link" onClick={() => setTries(tries + 1)}>Retry</button></p>;
  }
  if ("text" in got) return <div class="bean-work-prose"><Markdown text={got.text} /></div>;
  return word === "video"
    ? <video class="bean-work-media" controls src={got.url} aria-label={file.name} onError={() => setGot("failed")} />
    : <img class="bean-work-media" src={got.url} alt={file.name} onError={() => setGot("failed")} />;
}

/** A file Bean never opens or renders: where to find it. */
export function ListedFile({ workId, file }: { workId: string; file: WorkFile }) {
  const caps = useCapabilities();
  const [problem, setProblem] = useState("");
  const reveal = (): void => {
    setProblem("");
    window.bean.workFileReveal(workId, file.id).then((there) => { if (!there) setProblem("File missing"); }, (err: unknown) => setProblem(stripIpcPrefix(err)));
  };
  return (
    <li class="bean-work-listed">
      <span class="bean-work-listed-name">{file.name}</span> <span class="bean-desk-dim">{sizeText(file.bytes)}</span>
      {caps.has("pathOpen") ? <button type="button" class="bean-desk-link" aria-label={`Show in Finder: ${file.name}`} onClick={reveal}>Show in Finder</button>
        : caps.host ? <span class="bean-desk-dim">Only on {caps.host}</span> : null}
      {problem ? <span role="alert" class="bean-desk-dim">{problem}: {file.name}</span> : null}
    </li>
  );
}
