import type { DroppedImage } from "../../channels.js";
import { localDate } from "../components/dashboard/runs.js";
import { docFileGuard, readImageFile } from "./chat-types.js";

// A sprout report attached to a chat from the Dashboard (#1715). The name's form is how a reopened chat
// knows the file was a report (nothing else is saved), so it is built and recognised here only.
const REPORT_FILE_RE = / report \d{4}-\d{2}-\d{2} \d{2}-\d{2}\.md$/;
export const isReportFile = (name: string): boolean => REPORT_FILE_RE.test(name);

/** `<sprout> report <YYYY-MM-DD HH-mm>.md`, from the run's local start time. */
export function reportFileName(routine: string, startedAt: string): string {
  const d = new Date(startedAt);
  const time = [d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, "0")).join("-");
  return `${routine.replace(/[<>:"/\\|?*\p{Cc}\u2028\u2029]+/gu, "-")} report ${localDate(startedAt)} ${time}.md`;
}

/** The report as a chat drop with no file on disk. One the chat refuses goes without its bytes: the chat says why. */
export async function reportDrop(routine: string, startedAt: string, digest: string): Promise<DroppedImage> {
  const file = new File([digest], reportFileName(routine, startedAt), { type: "text/markdown" });
  const drop: DroppedImage = { path: "", name: file.name, mimeType: file.type, size: file.size };
  if (docFileGuard(file.name, file.size)) return drop;
  return readImageFile(file).then(({ attachment }) => ({ ...drop, data: attachment.data }), () => drop);
}
