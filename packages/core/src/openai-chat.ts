import OpenAI from "openai";
import type { CacheKeyFamily, ConverseDeps, ConvoMsg, ToolCall } from "./converse.js";
import type { ImageGenDeps } from "./image-gen.js";
import { AGENT_RULES } from "./agent-rules.js";

// Bean's brain talks to /v1/responses, NOT /v1/chat/completions. OpenAI rejects function
// tools combined with any reasoning effort other than "none" on chat.completions for
// gpt-5.4-nano and newer, and converse() always sends tools — so chat.completions is a dead
// end for every current reasoning model. See .memory/project-openai-responses-api.md.
type ResponsesItem =
  | { role: "system" | "assistant"; content: string }
  | { role: "user"; content: string | Array<{ type: "input_text"; text: string } | { type: "input_image"; image_url: string } | { type: "input_file"; filename: string; file_data: string }> }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

interface ResponsesOutputItem {
  type: string;
  // A message part is either `output_text` (carrying `text`) or `refusal` (carrying `refusal`
  // and no text at all) — reading only `text` turns a refusal into an empty, silent reply.
  content?: Array<{ type?: string; text?: string; refusal?: string }> | null;
  call_id?: string;
  name?: string;
  arguments?: string;
}

// An `enum: []` — which every dynamic tool enum produces when its list is empty (no projects
// configured, no todo routines, no CLIs detected) — makes /v1/responses return status
// "incomplete" with reason "max_output_tokens", zero tokens used, and an empty output array.
// No error, just a chat that answers nothing. chat.completions tolerated it, so this only
// became fatal with the Responses port; strip those keys once here rather than at each of
// converse()'s tool definitions.
function stripEmptyEnums<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map(stripEmptyEnums) as T;
  if (schema === null || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "enum" && Array.isArray(value) && value.length === 0) continue;
    out[key] = stripEmptyEnums(value);
  }
  return out as T;
}

interface ResponsesClient {
  responses: {
    create: (args: {
      model: string;
      instructions?: string;
      input: ResponsesItem[];
      tools?: Array<{ type: "function"; name: string; description: string; parameters: object; strict: boolean } | { type: "web_search" }>;
      tool_choice?: "auto";
      reasoning?: { effort: string };
      store?: boolean;
      prompt_cache_key?: string;
    }, options?: { signal?: AbortSignal }) => Promise<{
      output?: ResponsesOutputItem[] | null;
      status?: string | null;
      incomplete_details?: { reason?: string | null } | null;
      error?: { message?: string | null } | null;
    }>;
  };
}

// One ConvoMsg can become several input items: an assistant turn carrying N tool calls is N
// sibling function_call items, not one message with a tool_calls array (the chat.completions
// shape). Callers flatMap this.
function toResponsesItems(message: ConvoMsg): ResponsesItem[] {
  if (message.role === "tool") {
    return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
  }
  if (message.role === "assistant") {
    const calls = (message.toolCalls ?? []).map((c): ResponsesItem => ({
      type: "function_call",
      call_id: c.id ?? c.name,
      name: c.name,
      arguments: JSON.stringify(c.args ?? {}),
    }));
    // A tool-calling turn's text is usually "", and an empty assistant message is a wasted
    // (and occasionally rejected) input item — keep it only when there is something to say.
    return message.content ? [{ role: "assistant", content: message.content }, ...calls] : calls;
  }
  if (message.role === "user" && Array.isArray(message.content)) {
    return [{
      role: "user",
      content: message.content.map((p) =>
        p.type === "text"
          ? { type: "input_text" as const, text: p.text }
          : p.type === "image"
            ? { type: "input_image" as const, image_url: `data:${p.image.mimeType};base64,${p.image.data}` }
            : { type: "input_file" as const, filename: p.file.filename, file_data: `data:application/pdf;base64,${p.file.data}` }),
    }];
  }
  return [message as { role: "system"; content: string } | { role: "user"; content: string }];
}

// Static strings only: a family maps to a fixed key, so no caller (or user text) can mint one.
const CACHE_KEYS: Record<CacheKeyFamily, string> = {
  "converse-desktop": "bean-converse-desktop",
  "converse-chatops": "bean-converse-chatops",
  pulse: "bean-pulse",
  "memory-extract": "bean-memory-extract",
  "memory-dream": "bean-memory-dream",
  "routine-step": "bean-routine-step",
  utility: "bean-utility",
};

export function makeOpenAIConverseWithClient(client: ResponsesClient): ConverseDeps["chat"] {
  return async ({ model, messages, tools, webSearch, signal, effort, cacheKey }) => {
    const res = await client.responses.create({
      model,
      // Bean's fixed runtime rules, on every brain call (converse, routine steps, memory,
      // compaction, …) — this adapter is the one seam. A constant, so the prefix cache holds.
      instructions: AGENT_RULES,
      input: messages.flatMap(toResponsesItems),
      // strict must be sent explicitly: Responses treats an omitted `strict` as true, and a
      // strict schema makes EVERY property required. That silently broke the optional
      // arguments converse() relies on — propose_run's no-project scratch run became
      // unreachable, and propose_delegate's optional skill/cli/model were forced.
      // The built-in web_search runs server-side within this one call: its `web_search_call`
      // output items are dropped below like reasoning items, and the answer arrives as text.
      tools: [
        ...tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: stripEmptyEnums(t.parameters), strict: false })),
        ...(webSearch ? [{ type: "web_search" as const }] : []),
      ],
      tool_choice: "auto",
      // Omitted unless the caller (a sprout chat step) pinned one: sending reasoning.effort to a
      // model that has no reasoning (gpt-4o-mini) is a hard 400, so absent = the model's default.
      ...(effort ? { reasoning: { effort } } : {}),
      // Responses defaults to store:true, which would persist every Bean conversation in the
      // user's OpenAI account — chat.completions never did. Not a setting; keep it off.
      store: false,
      // Routing hint for OpenAI's prefix cache: one key per caller family (same system prompt and
      // tool schemas), so incompatible prefixes don't crowd one bucket. Untagged callers share
      // the legacy key. See .memory/convention-prompt-prefix-caching.md.
      prompt_cache_key: (cacheKey && CACHE_KEYS[cacheKey]) ?? "bean-converse",
    }, { signal });
    let content = "";
    const toolCalls: ToolCall[] = [];
    const malformedToolCalls: { id?: string; name: string }[] = [];
    for (const item of res.output ?? []) {
      if (item.type === "message") {
        for (const part of item.content ?? []) content += part.text ?? part.refusal ?? "";
        continue;
      }
      // Reasoning items also arrive here and are dropped: the tool round trip is accepted
      // without echoing them back, so Bean's 3-round loop carries no reasoning state.
      if (item.type !== "function_call" || !item.name) continue;
      try {
        toolCalls.push({ id: item.call_id, name: item.name, args: JSON.parse(item.arguments ?? "{}") });
      } catch {
        // Never run or partially parse it; converse() answers it with an error so the model can retry.
        malformedToolCalls.push({ ...(item.call_id ? { id: item.call_id } : {}), name: item.name });
      }
    }
    // Anything short of a completed response must not pass silently. A failed or cancelled
    // response has no trustworthy output at all; a truncated one must never trigger a tool
    // call, and its partial text is labelled rather than presented as a finished answer.
    // converse() turns each throw into a visible reply naming the reason.
    if (res.status === "failed" || res.status === "cancelled") {
      throw new Error(`response ${res.status}${res.error?.message ? `: ${res.error.message}` : ""}`);
    }
    if (res.status === "incomplete" && (!content || toolCalls.length > 0)) {
      throw new Error(`response incomplete (${res.incomplete_details?.reason ?? "unknown reason"})`);
    }
    if (res.status === "incomplete") return { content: `${content}\n\n_(cut off — the model hit its output limit.)_`, toolCalls, incomplete: true };
    return { content, toolCalls, ...(malformedToolCalls.length > 0 ? { malformedToolCalls } : {}) };
  };
}

export function makeOpenAIConverse(apiKey: string): ConverseDeps["chat"] {
  const client = new OpenAI({ apiKey }) as unknown as ResponsesClient;
  return makeOpenAIConverseWithClient(client);
}

interface ImageClient {
  images: { generate: (a: { model: string; prompt: string; response_format?: "b64_json" }, options?: { signal?: AbortSignal }) => Promise<{ data?: Array<{ b64_json?: string }> }> };
}

export function makeOpenAIImageGenWithClient(client: ImageClient): ImageGenDeps["generate"] {
  return async ({ model, prompt, signal }) => {
    // gpt-image-* always returns b64 and rejects response_format; dall-e-* defaults to a URL,
    // so it must be asked for b64 explicitly or generation "succeeds" with no data for us.
    const res = await client.images.generate({
      model, prompt,
      ...(model.startsWith("dall-e") ? { response_format: "b64_json" as const } : {}),
    }, { signal });
    const b64 = res.data?.[0]?.b64_json;
    if (!b64) throw new Error("Images API returned no image data");
    return { b64 };
  };
}

export function makeOpenAIImageGen(apiKey: string): ImageGenDeps["generate"] {
  return makeOpenAIImageGenWithClient(new OpenAI({ apiKey }) as unknown as ImageClient);
}

interface TranscribeClient {
  audio: { transcriptions: { create: (a: { model: string; file: File }) => Promise<{ text: string }> } };
}

/** Speech-to-text for voice messages: audio bytes in, transcript out. */
export type Transcribe = (audio: ArrayBuffer, filename: string, mimeType: string) => Promise<string>;

export function makeOpenAITranscribeWithClient(client: TranscribeClient, model = "gpt-4o-mini-transcribe"): Transcribe {
  return async (audio, filename, mimeType) => {
    const res = await client.audio.transcriptions.create({ model, file: new File([audio], filename, { type: mimeType }) });
    return res.text.trim();
  };
}

export function makeOpenAITranscribe(apiKey: string): Transcribe {
  return makeOpenAITranscribeWithClient(new OpenAI({ apiKey }) as unknown as TranscribeClient);
}

interface SpeakClient {
  audio: { speech: { create: (a: { model: string; voice: string; input: string; instructions: string; response_format: "mp3" }) => Promise<{ arrayBuffer: () => Promise<ArrayBuffer> }> } };
}

/** Text-to-speech for voice replies: text in, mp3 bytes out. */
export type Speak = (text: string) => Promise<Buffer>;

// The speech endpoint rejects input over 4096 chars — a long reply gets its opening read aloud.
const MAX_SPEECH_CHARS = 4096;

// ponytail: voice + tone hardcoded (picked by ear: warm, soft, professional); add a config knob if it needs switching.
const SPEECH_INSTRUCTIONS = "Speak in a warm, soft, professional tone. Calm, relaxed pace, gentle and reassuring.";

export function makeOpenAISpeakWithClient(client: SpeakClient, model = "gpt-4o-mini-tts", voice = "marin"): Speak {
  return async (text) => {
    const res = await client.audio.speech.create({ model, voice, input: text.slice(0, MAX_SPEECH_CHARS), instructions: SPEECH_INSTRUCTIONS, response_format: "mp3" });
    return Buffer.from(await res.arrayBuffer());
  };
}

export function makeOpenAISpeak(apiKey: string): Speak {
  return makeOpenAISpeakWithClient(new OpenAI({ apiKey }) as unknown as SpeakClient);
}

interface EmbedClient {
  embeddings: { create: (a: { model: string; input: string[] }) => Promise<{ data?: Array<{ embedding?: number[]; index?: number }> | null }> };
}

/** Text embeddings: one vector per input, in input order. `model` is part of each cached
 * vector's hash, so switching models re-embeds instead of mixing vector spaces. No signal: a
 * caller that stops waiting still lets the request finish so its vectors get cached. */
export type Embed = ((texts: string[]) => Promise<Float32Array[]>) & { readonly model: string };

export function makeOpenAIEmbedWithClient(client: EmbedClient, model = "text-embedding-3-small"): Embed {
  return Object.assign(async (texts: string[]): Promise<Float32Array[]> => {
    if (texts.length === 0) return [];
    const res = await client.embeddings.create({ model, input: texts });
    const data = [...(res.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return data.map((d) => Float32Array.from(d.embedding ?? []));
  }, { model });
}

export function makeOpenAIEmbed(apiKey: string): Embed {
  return makeOpenAIEmbedWithClient(new OpenAI({ apiKey }) as unknown as EmbedClient);
}
