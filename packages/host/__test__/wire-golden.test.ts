import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAttention } from "../src/attention.js";
import {
  argsOk, attachDeviceGuard, bridgeAckGuard, bridgeGuard, checkHandshake, contractRange, nameList, roomDeletedGuard, roomListChangeGuard, roomPushGuard, roomSubscribedGuard, type Guard,
} from "../src/contract.js";
import { encodeFrame, frameReader, REMOTE_OPS } from "../src/remote.js";

// The same files ios/BeanLink's FrameCodecTests.swift reads: both sides must agree on every byte.
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/wire/${name}`, import.meta.url), "utf8");

type Msg = Record<string, unknown>;
const golden = fixture("frames.txt").split("\n").filter((l) => l && !l.startsWith("#")).map((line) => {
  const [name, header] = line.split(" ", 2) as [string, string];
  const body = line.slice(name.length + header.length + 2);
  return { name, header, body, msg: JSON.parse(body) as Msg };
});
const read = (chunks: Buffer[]): { frames: unknown[]; error?: string } => {
  const frames: unknown[] = [];
  let error: string | undefined;
  const reader = frameReader((m) => frames.push(m), (why) => { expect(error).toBeUndefined(); error = why; });
  for (const c of chunks) reader(c);
  reader.end();
  return { frames, ...(error !== undefined ? { error } : {}) };
};

describe("golden frames", () => {
  it.each(golden)("$name", ({ header, body, msg }) => {
    const bytes = Buffer.concat([Buffer.from(header, "hex"), Buffer.from(body, "utf8")]);
    expect(read([bytes])).toEqual({ frames: [msg] });
    expect(encodeFrame(msg)!.subarray(0, 4).toString("hex")).toBe(header);
    expect(read([encodeFrame(msg)!])).toEqual({ frames: [msg] });
  });

  // The fixtures are what a v11 peer really sends, not what this file thinks it does.
  it("each is a frame of the contract, and every type is there", () => {
    const { isSafeInteger } = Number;
    const handshake = (m: Msg): boolean => { const c = checkHandshake(m.handshake); return c.ok || c.reason === "version"; };
    const valid: Record<string, Guard> = {
      bridge: bridgeGuard, bridgeAck: bridgeAckGuard, room: roomPushGuard, roomDeleted: roomDeletedGuard,
      attach: (v) => { const m = v as Msg; return contractRange(m) !== undefined && attachDeviceGuard(m.device) && (m.features === undefined || nameList(m.features, 32) !== undefined); },
      attached: (v) => checkHandshake((v as Msg).handshake).ok && isSafeInteger((v as Msg).generation),
      call: (v) => argsOk(REMOTE_OPS[(v as Msg).op as string]!.args, (v as Msg).args as unknown[]),
      result: (v) => { const m = v as Msg; return isSafeInteger(m.id) && (m.ok === true ? m.value == null || roomSubscribedGuard(m.value) : typeof m.error === "string"); },
      update: (v) => typeof (v as Msg).force === "boolean" || typeof ((v as Msg).result as Msg).status === "string",
      push: (v) => isSafeInteger((v as Msg).seq),
      event: (v) => (v as Msg).kind !== "threads" || roomListChangeGuard((v as Msg).payload),
      error: (v) => typeof (v as Msg).message === "string" && ((v as Msg).handshake === undefined || handshake(v as Msg)),
      heartbeat: (v) => (v as Msg).foreground === undefined || parseAttention(v) !== undefined,
      resume: (v) => typeof (v as Msg).acks === "object", detach: () => true,
      busy: () => true, revoked: () => true, hologram: () => true, // an older core's, and one nobody knows yet
    };
    expect(golden.filter(({ msg }) => !valid[msg.type as string]?.(msg)).map((g) => g.name)).toEqual([]);
    expect(new Set(golden.map((g) => g.msg.type))).toEqual(new Set(Object.keys(valid)));
  });

  it("half an emoji is sent as the replacement character, a whole one and a written-out escape as they are", () => {
    const { header, body } = golden.find((g) => g.name === "cut-emoji")!;
    expect(encodeFrame({ type: "error", message: "cut \ud83d" })!.toString("latin1")).toBe(Buffer.concat([Buffer.from(header, "hex"), Buffer.from(body)]).toString("latin1"));
    expect(read([encodeFrame({ "k\ud83d": "\udc00\\\ud83d" })!]).frames).toEqual([{ "k\uFFFD": "\uFFFD\\\uFFFD" }]);
    for (const text of ["🏔️", String.raw`\ud83d`]) expect(read([encodeFrame({ text })!]).frames).toEqual([{ text }]);
  });
});

describe("golden streams", () => {
  const errors: Record<string, RegExp> = { empty: /^empty frame$/, oversized: /over the .* cap/, malformed: /^malformed frame$/, truncated: /ended inside a frame/ };
  it.each(JSON.parse(fixture("streams.json")) as { name: string; chunks: string[]; frames: string[]; error?: string }[])("$name", ({ chunks, frames, error }) => {
    const got = read(chunks.map((c) => Buffer.from(c, "hex")));
    expect(got.frames).toEqual(frames.map((f) => JSON.parse(f) as unknown));
    if (error === undefined) expect(got.error).toBeUndefined();
    else expect(got.error).toMatch(errors[error]!);
  });
});
