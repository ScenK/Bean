// The files a command step hands in through its BEAN_DELIVER_DIR folder (#1783). Bean copies them as the step
// ends; work-store.ts gives them to a work when the run's leg settles.
import { chmodSync, constants, createWriteStream, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { dirname, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { dbFile, workFilesDir } from "./config.js";
import { openDb, transaction } from "./db.js";
import { claimTempName, isLeftover, releaseTemp, withReportPath } from "./signal-writes.js";

export const WORK_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const WORK_FILES_MAX = 20;
export const WORK_FILE_KINDS = ["mp4", "webm", "png", "jpg", "webp", "md", "html"] as const;
export type WorkFileKind = (typeof WORK_FILE_KINDS)[number];
export const IMAGE_KINDS: readonly WorkFileKind[] = ["png", "jpg", "webp"];
/** HTML goes out as text: Bean never renders it. */
const MIME: Record<WorkFileKind, string> = {
  mp4: "video/mp4", webm: "video/webm", png: "image/png", jpg: "image/jpeg", webp: "image/webp", md: "text/markdown", html: "text/plain",
};
/** A file a work has. `name` is what the step called it; `kind` its type, and its extension on disk. */
export interface WorkFile { id: string; entryId: string; name: string; kind: WorkFileKind; bytes: number }
/** A copy under a temporary name, not on any work yet. */
export interface StagedFile { path: string; name: string; kind: WorkFileKind; bytes: number }
/** `reason` is Bean's own fixed wording. */
export interface NotKept { name: string; reason: string }
export interface HandedIn { files: StagedFile[]; notKept: NotKept[] }

export const TOO_MANY = `more than ${WORK_FILES_MAX} files`;
const TEMP_RE = /^\d+-[0-9a-f-]{36}\.part$/;
const STORED_RE = new RegExp(`^([0-9a-f-]{36})\\.(?:${WORK_FILE_KINDS.join("|")})$`);

export const workFilePath = (dir: string, f: Pick<WorkFile, "id" | "kind">): string => join(workFilesDir(dir), `${f.id}.${f.kind}`);
/** A file name as shown: no line breaks, control or direction marks. */
const shownName = (name: string): string => name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "�");

/** The folder works keep files in, or undefined when there is none yet. Throws when a link or a file is in its
 * place: Bean would write and delete somewhere else. */
function storageFolder(dir: string): string | undefined {
  const folder = workFilesDir(dir);
  const at = lstatSync(folder, { throwIfNoEntry: false });
  if (at && !at.isDirectory()) throw new Error(`${folder} isn't a plain folder`);
  return at && folder;
}

/** Runs a command with its own empty folder and adds what it left there as `files` to the outcome, or to the
 * error when the command was stopped or timed out. Never fails the command. Each copy's path also goes
 * into `staged`: whoever owns the set removes those no work took (`releaseTemp`). */
export function withDeliverDir<T extends object>(
  dir: string, staged: Set<string> | undefined, run: (folder: string) => Promise<T>,
): Promise<T & { files?: HandedIn }> {
  return withReportPath(dir, "", (p) => mkdirSync(p, { mode: 0o700 }), async (folder) => {
    const handedIn = async (): Promise<{ files?: HandedIn }> => {
      const files = await stageFiles(dir, folder, staged);
      return files.files.length + files.notKept.length > 0 ? { files } : {};
    };
    let result: T;
    try {
      result = await run(folder);
    } catch (err) {
      throw err instanceof Error ? Object.assign(err, await handedIn()) : err;
    }
    return { ...result, ...(await handedIn()) };
  });
}

async function stageFiles(dir: string, folder: string, staged: Set<string> | undefined): Promise<HandedIn> {
  const out: HandedIn = { files: [], notKept: [] };
  let names: string[];
  try {
    const at = lstatSync(folder, { throwIfNoEntry: false });
    if (!at) return out; // removed = nothing handed in
    // The command owns the path by now: a link in its place could lead anywhere.
    if (!at.isDirectory()) throw new Error("not a folder");
    names = (await readdir(folder)).sort();
  } catch {
    return { files: [], notKept: [{ name: "Everything it handed in", reason: "the folder can't be read" }] };
  }
  if (names.length === 0) return out;
  try {
    if (!storageFolder(dir)) mkdirSync(workFilesDir(dir), { recursive: true });
    chmodSync(workFilesDir(dir), 0o700); // also one that was there before
  } catch (err) {
    console.error("bean: can't keep files", err);
    return { files: [], notKept: [{ name: "Everything it handed in", reason: "Bean's folder for files (work) can't be used" }] };
  }
  for (const raw of names) {
    const name = shownName(raw);
    if (out.files.length >= WORK_FILES_MAX) { out.notKept.push({ name, reason: TOO_MANY }); continue; }
    const temp = join(workFilesDir(dir), claimTempName(".part"));
    staged?.add(temp);
    const got = await stageFile(join(folder, raw), temp).catch(() => "it couldn't be copied");
    if (typeof got === "string") { releaseTemp(temp); staged?.delete(temp); out.notKept.push({ name, reason: got }); }
    else out.files.push({ path: temp, name, ...got });
  }
  return out;
}

/** Copies one file, or says why it isn't kept. Everything is checked on the opened file, so it can't be swapped in between. */
async function stageFile(from: string, temp: string): Promise<{ kind: WorkFileKind; bytes: number } | string> {
  let src: Awaited<ReturnType<typeof open>>;
  try {
    // No symlink is followed, and a pipe can't block the open.
    src = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const { code = "" } = err as NodeJS.ErrnoException;
    return ["ELOOP", "ENXIO", "EOPNOTSUPP", "ENOTSUP"].includes(code) ? "it isn't a regular file" : "it can't be read";
  }
  try {
    const stat = await src.stat();
    if (!stat.isFile()) return "it isn't a regular file";
    if (stat.nlink !== 1) return "it is a hard link";
    const kind = WORK_FILE_KINDS.find((k) => `.${k}` === extname(from).toLowerCase());
    if (!kind) return `only ${WORK_FILE_KINDS.map((k) => `.${k}`).join(" ")} files are kept`;
    const tooBig = `it is over ${WORK_FILE_MAX_BYTES / 1024 / 1024} MB`;
    if (stat.size > WORK_FILE_MAX_BYTES) return tooBig;
    // It may still grow: read at most one byte over the limit.
    const to = createWriteStream(temp, { flags: "wx", mode: 0o600 });
    await pipeline(src.createReadStream({ start: 0, end: WORK_FILE_MAX_BYTES, autoClose: false }), to);
    return to.bytesWritten > WORK_FILE_MAX_BYTES ? tooBig : { kind, bytes: to.bytesWritten };
  } finally {
    await src.close();
  }
}

/** Gives a staged file to a leg. Call it in the leg's transaction: the sweep takes a write lock too, so it
 * never sees the file without its row. False = the copy is gone. */
export function storeFile(db: DatabaseSync, entryId: string, f: StagedFile): boolean {
  const id = randomUUID();
  try {
    renameSync(f.path, join(dirname(f.path), `${id}.${f.kind}`));
  } catch (err) {
    console.error("bean: couldn't keep a file a sprout handed in", err);
    return false;
  }
  db.prepare("INSERT INTO work_files (id, work_id, entry_id, name, kind, bytes) SELECT ?, work_id, id, ?, ?, ? FROM work_entries WHERE id = ?")
    .run(id, f.name, f.kind, f.bytes, entryId);
  return true;
}

export function filesOf(db: DatabaseSync, workId: string): WorkFile[] {
  return db.prepare("SELECT id, entry_id AS entryId, name, kind, bytes FROM work_files WHERE work_id = ? ORDER BY rowid").all(workId) as unknown as WorkFile[];
}

const fileOf = (db: DatabaseSync, workId: string, fileId: string): WorkFile | undefined => filesOf(db, workId).find((f) => f.id === fileId);

export type WorkFileData = { mime: string; /** Base64. */ data: string } | { missing: true };
/** One file of that work. Size and type are checked again on the opened file: the folder is the user's. */
export async function readWorkFile(dir: string, workId: string, fileId: string): Promise<WorkFileData> {
  const f = fileOf(openDb(dbFile(dir)), workId, fileId);
  if (!f || !Object.hasOwn(MIME, f.kind)) return { missing: true };
  try {
    if (!storageFolder(dir)) return { missing: true };
    const src = await open(workFilePath(dir, f), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await src.stat();
      if (!stat.isFile() || stat.size > WORK_FILE_MAX_BYTES) return { missing: true };
      return { mime: MIME[f.kind], data: (await src.readFile()).toString("base64") };
    } finally {
      await src.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("bean: couldn't read a file of a work", err);
    return { missing: true };
  }
}

/** Where Bean's copy of that work's file is, for the shell on this machine only. Undefined = it is gone. */
export function locateWorkFile(dir: string, workId: string, fileId: string): string | undefined {
  const f = fileOf(openDb(dbFile(dir)), workId, fileId);
  if (!f || !Object.hasOwn(MIME, f.kind)) return undefined;
  try {
    const path = workFilePath(dir, f);
    return storageFolder(dir) && lstatSync(path, { throwIfNoEntry: false })?.isFile() ? path : undefined;
  } catch (err) {
    console.error("bean: couldn't find a file of a work", err);
    return undefined;
  }
}

/** Removes Bean's copy. The row goes first: a copy left behind is swept at the next start. False = no such file on that work. */
export function removeWorkFile(db: DatabaseSync, dir: string, workId: string, fileId: string): boolean {
  const f = fileOf(db, workId, fileId);
  if (!f) return false;
  db.prepare("DELETE FROM work_files WHERE id = ?").run(f.id);
  try {
    if (storageFolder(dir)) rmSync(workFilePath(dir, f), { force: true });
  } catch (err) {
    console.error("bean: couldn't remove a file of a work", err);
  }
  return true;
}

/** Removes the copies a crash left without a row. Only names Bean gives; a live process's temporary ones stay. */
export function sweepWorkFiles(db: DatabaseSync, dir: string): void {
  const folder = storageFolder(dir);
  if (!folder) return;
  transaction(db, () => {
    const row = db.prepare("SELECT 1 FROM work_files WHERE id = ?");
    for (const name of readdirSync(folder)) {
      const id = STORED_RE.exec(name)?.[1];
      if (id !== undefined ? !row.get(id) : TEMP_RE.test(name) && isLeftover(name)) rmSync(join(folder, name), { force: true });
    }
  });
}
