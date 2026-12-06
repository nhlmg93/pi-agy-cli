/**
 * Resolves pi's Context / TranscriptContext (system prompt + active tools +
 * non-system messages), converts history into ACP prompt blocks (text + native
 * images) within `agy`'s 192 KB single-prompt limit, and extracts trailing tool
 * results (including native image blocks) for handoff episodes.
 */

import { createHash } from "node:crypto";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
  type Context as PiContext,
  type ImageContent,
  type JsonObject,
  type JsonValue,
  type Message,
  type SystemMessage,
  type TextContent,
  type Tool,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "./cli-protocol.ts";
import type { McpContentBlock } from "./mcp-inband.ts";
import { buildCompactedToolInstructions, PI_MCP_SERVER_NAME } from "./tool-mapping.ts";

/** Kept safely below agy's 192,000-byte single USER_INPUT limit. */
export const REPLAY_BUDGET_BYTES = 160_000;
export const PRELUDE_CHUNK_BYTES = 184_000;

/** Max combined UTF-8 bytes of tool results fed to a warm process on handoff. */
export const MAX_HANDOFF_RESULT_BYTES = 128_000;
const MIN_HISTORY_HEADROOM_BYTES = 16_000;
const MIN_TRUNCATED_ENTRY_BYTES = 1_024;
const PRELUDE_ACK_SUFFIX = "\n\nReply with OK and wait for the next message.";

/**
 * Built-in `agy` slash commands that `agy acp` intercepts anywhere inside a
 * `session/prompt` text block (hoisting the token onto the end of
 * `<USER_REQUEST>` and injecting its slash-command prompt into metadata).
 * pi owns slash commands before requests reach the provider, so these are
 * always literal text and must be neutralized before sending to `agy`.
 */
const AGY_SLASH_COMMAND_PATTERN =
  /(^|[\s([{"'`])\/(compact|goal|schedule|browser|plan|grill-me|teamwork|learn|boost|swarm|artifact)(?![\w/-])/g;

export function neutralizeAgySlashCommands(text: string): string {
  return text.replace(AGY_SLASH_COMMAND_PATTERN, "$1/\u200b$2");
}

function textPromptBlock(text: string): AcpPromptBlock {
  return { type: "text", text: neutralizeAgySlashCommands(text) };
}

export type PiInputContext = PiContext | TranscriptContext;

export interface ResolvedPiRequest {
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly messages: readonly Message[];
}

export interface IncomingToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly text: string;
  readonly content: readonly McpContentBlock[];
  readonly isError: boolean;
}

export function resolvePiRequest(context: PiInputContext): ResolvedPiRequest {
  const isTranscript = context.messages.some((m) => m.role === "system");
  const messages = context.messages.filter((m) => m.role !== "system");

  const tools = isTranscript
    ? getCurrentTools(context.messages)
    : "tools" in context
      ? (context.tools ?? [])
      : [];

  const systemPrompt = isTranscript
    ? getCurrentSystemPrompt(context.messages)
    : "systemPrompt" in context
      ? (context.systemPrompt ?? "")
      : "";

  return { systemPrompt, tools, messages };
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";

  if (utf8Bytes(text) <= maxBytes) return text;
  const suffix = "\n[...truncated]";
  const target = maxBytes - utf8Bytes(suffix);

  if (target <= 0) return "";
  let bytes = 0;
  let end = 0;

  for (const ch of text) {
    const chBytes = utf8Bytes(ch);

    if (bytes + chBytes > target) break;
    bytes += chBytes;
    end += ch.length;
  }

  return text.slice(0, end) + suffix;
}

function isPlainJsonObject(value: JsonValue): value is JsonObject {
  // `Object(v) === v` holds only for non-primitives (objects and arrays).
  return value !== null && Object(value) === value && !Array.isArray(value);
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

function compareKeys(a: string, b: string): number {
  if (a < b) return -1;

  return a > b ? 1 : 0;
}

/** Recursively sorts object keys so equal JSON values serialize identically. */
function canonicalizeJson(value: JsonValue): JsonValue {
  if (isJsonArray(value)) return value.map((item) => canonicalizeJson(item));

  if (!isPlainJsonObject(value)) return value;

  const entries = Object.entries(value).sort(([a], [b]) => compareKeys(a, b));

  return Object.fromEntries(entries.map(([key, item]) => [key, canonicalizeJson(item)]));
}

function normalizeTextOrImage(block: TextContent | ImageContent): JsonObject {
  if (block.type === "text") return { type: "text", text: block.text };

  return { type: "image", mimeType: block.mimeType, data: block.data };
}

function normalizeAssistantBlock(block: AssistantMessage["content"][number]): JsonObject {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", thinking: block.thinking, redacted: block.redacted ?? false };
    case "toolCall":
      return {
        type: "toolCall",
        id: block.id,
        name: block.name,
        arguments: canonicalizeJson(block.arguments),
      };
  }
}

function normalizeSystemContent(content: SystemMessage["content"]): string {
  if (!Array.isArray(content)) return content;

  return content.map((block) => block.text).join("\n");
}

/**
 * Role + semantic content only. Ephemeral fields (usage, timestamps, durations,
 * signatures, response ids/models, thinking levels, diagnostics, stop reasons,
 * error messages, api/provider/model, details, nestedCalls) are excluded.
 */
function normalizeMessageForHash(message: Message): JsonObject {
  switch (message.role) {
    case "user":
      return {
        role: "user",
        content: Array.isArray(message.content)
          ? message.content.map((block) => normalizeTextOrImage(block))
          : [{ type: "text", text: message.content }],
      };
    case "assistant":
      return {
        role: "assistant",
        content: message.content.map((block) => normalizeAssistantBlock(block)),
      };
    case "toolResult":
      return {
        role: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        isError: message.isError,
        content: message.content.map((block) => normalizeTextOrImage(block)),
      };
    case "system":
      return { role: "system", content: normalizeSystemContent(message.content) };
  }
}

/** SHA-256 hex digest over pi history, ignoring ephemeral per-message metadata. */
export function computeHistoryHash(messages: readonly Message[]): string {
  const normalized = messages.map((message) => normalizeMessageForHash(message));

  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export function historyHashOfPrefix(
  messages: readonly Message[],
  prefixLength: number,
): string | undefined {
  if (prefixLength < 0 || prefixLength > messages.length) return undefined;

  return computeHistoryHash(messages.slice(0, prefixLength));
}

export function measureToolResultBytes(result: IncomingToolResult): number {
  let total = 0;

  for (const block of result.content) {
    total +=
      block.type === "text"
        ? utf8Bytes(block.text)
        : utf8Bytes(block.data) + utf8Bytes(block.mimeType);
  }

  return total;
}

export function exceedsHandoffResultLimit(
  results: readonly IncomingToolResult[],
  maxBytes: number = MAX_HANDOFF_RESULT_BYTES,
): boolean {
  let total = 0;

  for (const result of results) {
    total += measureToolResultBytes(result);
  }

  return total > maxBytes;
}

function splitUtf8Chunks(text: string, maxBytes: number): readonly string[] {
  if (utf8Bytes(text) <= maxBytes) return [text];
  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let bytes = 0;
    let end = start;

    for (const ch of text.slice(start)) {
      const chBytes = utf8Bytes(ch);

      if (bytes + chBytes > maxBytes && end > start) break;
      bytes += chBytes;
      end += ch.length;
    }

    chunks.push(text.slice(start, end));
    start = end;
  }

  return chunks;
}

function renderMessageText(message: Message): string {
  if (!Array.isArray(message.content)) {
    return message.content;
  }

  return message.content
    .map((block) => {
      if (block.type === "text") return block.text;

      if (block.type === "thinking") return `[thinking]\n${block.thinking}`;

      if (block.type === "toolCall") {
        return `[toolCall ${block.name}] ${JSON.stringify(block.arguments)}`;
      }

      if (block.type === "image") return "[image]";

      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function renderLabeledMessage(message: Message): string {
  return `${message.role.toUpperCase()}:\n${renderMessageText(message)}`;
}

function renderToolResultText(message: ToolResultMessage): string {
  return message.content
    .map((block) => {
      if (block.type === "text") return block.text;

      if (block.type === "image") return "[image]";

      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractToolResultContent(message: ToolResultMessage): readonly McpContentBlock[] {
  const blocks: McpContentBlock[] = [];

  for (const block of message.content) {
    if (block.type === "text") {
      blocks.push({ type: "text", text: block.text });
    } else if (block.type === "image" && block.data && block.mimeType) {
      blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function extractTrailingImages(message: Message | undefined): readonly AcpPromptBlock[] {
  if (!message || !Array.isArray(message.content)) return [];
  const images: AcpPromptBlock[] = [];

  for (const block of message.content) {
    if (block.type === "image" && block.data && block.mimeType) {
      images.push({ type: "image", data: block.data, mimeType: block.mimeType });
    }
  }

  return images;
}

function buildHeaderSections(resolved: ResolvedPiRequest): readonly string[] {
  const sections: string[] = [];

  if (resolved.systemPrompt) {
    sections.push(`SYSTEM:\n${resolved.systemPrompt}`);
  }

  if (resolved.tools.length > 0) {
    const names = resolved.tools.map((t) => `mcp_${PI_MCP_SERVER_NAME}_${t.name}`).join(", ");
    sections.push(
      `TOOL ROUTING:\nAlways use the ${PI_MCP_SERVER_NAME} MCP tools (${names}) instead of native built-in tools.`,
    );
    const compacted = buildCompactedToolInstructions(resolved.tools);

    if (compacted) {
      sections.push(compacted);
    }
  }

  return sections;
}

function packHistoryNewestFirst(
  historyMessages: readonly Message[],
  budgetBytes: number,
): readonly string[] {
  if (historyMessages.length === 0 || budgetBytes <= 0) return [];
  const selected: string[] = [];
  let used = 0;

  for (let i = historyMessages.length - 1; i >= 0; i--) {
    const rendered = renderLabeledMessage(historyMessages[i]);
    const sepBytes = selected.length > 0 ? 2 : 0;
    const entryBytes = utf8Bytes(rendered);

    if (used + sepBytes + entryBytes <= budgetBytes) {
      selected.push(rendered);
      used += sepBytes + entryBytes;
      continue;
    }

    // If the newest history item alone doesn't fit, head-truncate it so recent context survives.
    const remaining = budgetBytes - used - sepBytes;

    if (selected.length === 0 && remaining >= MIN_TRUNCATED_ENTRY_BYTES) {
      selected.push(truncateUtf8Bytes(rendered, remaining));
    }

    break;
  }

  selected.reverse();

  return selected;
}

function buildFlatPromptFromResolved(resolved: ResolvedPiRequest): string {
  const header = buildHeaderSections(resolved);
  const last = resolved.messages[resolved.messages.length - 1];
  const prior = last ? resolved.messages.slice(0, -1) : [];
  const headerBytes = utf8Bytes(header.join("\n\n"));
  // Header plus its trailing "\n\n" separator.
  const headerOverhead = headerBytes > 0 ? headerBytes + 2 : 0;
  const maxLiveBytes = Math.max(0, REPLAY_BUDGET_BYTES - headerOverhead);

  const liveCap =
    prior.length > 0 && maxLiveBytes >= MIN_HISTORY_HEADROOM_BYTES + MIN_TRUNCATED_ENTRY_BYTES
      ? maxLiveBytes - MIN_HISTORY_HEADROOM_BYTES
      : maxLiveBytes;

  const liveSection = last ? truncateUtf8Bytes(renderLabeledMessage(last), liveCap) : "";
  const liveOverhead = liveSection ? utf8Bytes(liveSection) + 2 : 0;
  const historyBudget = Math.max(0, REPLAY_BUDGET_BYTES - headerOverhead - liveOverhead);
  const packedHistory = packHistoryNewestFirst(prior, historyBudget);

  const sections: string[] = [...header, ...packedHistory];

  if (liveSection) sections.push(liveSection);

  return sections.join("\n\n");
}

export function buildFlatPrompt(context: PiInputContext): string {
  return buildFlatPromptFromResolved(resolvePiRequest(context));
}

/**
 * Builds one or more ACP prompt turns for a `spawn` episode.
 * When system instructions + compacted tool schemas + live input would exceed
 * `REPLAY_BUDGET_BYTES` or starve history, instructions are sent first as
 * prelude prompt(s) so history and live input stay intact within `agy`'s
 * 192 KB single-prompt limit.
 */
export function buildSpawnPrompts(context: PiInputContext): readonly (readonly AcpPromptBlock[])[] {
  const resolved = resolvePiRequest(context);
  const headerText = buildHeaderSections(resolved).join("\n\n");
  const last = resolved.messages[resolved.messages.length - 1];
  const prior = last ? resolved.messages.slice(0, -1) : [];
  const rawLiveSection = last ? renderLabeledMessage(last) : "";
  const images = extractTrailingImages(last);

  const headerBytes = utf8Bytes(headerText);
  const rawLiveBytes = utf8Bytes(rawLiveSection);

  const needsPrelude =
    headerBytes > 0 &&
    (headerBytes + rawLiveBytes + 2 > REPLAY_BUDGET_BYTES ||
      (prior.length > 0 &&
        REPLAY_BUDGET_BYTES - headerBytes - rawLiveBytes - 2 < MIN_HISTORY_HEADROOM_BYTES));

  if (!needsPrelude) {
    const text = buildFlatPromptFromResolved(resolved);
    const blocks: AcpPromptBlock[] = [];

    if (text) blocks.push(textPromptBlock(text));
    blocks.push(...images);

    return [blocks];
  }

  const maxChunkBytes = PRELUDE_CHUNK_BYTES - utf8Bytes(PRELUDE_ACK_SUFFIX);

  const preludeChunks = splitUtf8Chunks(headerText, maxChunkBytes).map(
    (chunk): readonly AcpPromptBlock[] => [textPromptBlock(chunk + PRELUDE_ACK_SUFFIX)],
  );

  const liveCap =
    prior.length > 0
      ? Math.max(MIN_TRUNCATED_ENTRY_BYTES, REPLAY_BUDGET_BYTES - MIN_HISTORY_HEADROOM_BYTES)
      : REPLAY_BUDGET_BYTES;

  const liveSection = last ? truncateUtf8Bytes(rawLiveSection, liveCap) : "";
  const liveOverhead = liveSection ? utf8Bytes(liveSection) + 2 : 0;
  const historyBudget = Math.max(0, REPLAY_BUDGET_BYTES - liveOverhead);
  const packedHistory = packHistoryNewestFirst(prior, historyBudget);
  const finalSections: string[] = [...packedHistory];

  if (liveSection) finalSections.push(liveSection);
  const finalText = finalSections.join("\n\n");

  const finalBlocks: AcpPromptBlock[] = [];

  if (finalText) finalBlocks.push(textPromptBlock(finalText));
  finalBlocks.push(...images);

  return [...preludeChunks, finalBlocks];
}

export function buildLatestUserPrompt(context: PiInputContext, toolUpdateDelta?: string): string {
  const resolved = resolvePiRequest(context);
  const last = resolved.messages[resolved.messages.length - 1];
  const body = last ? renderMessageText(last) : "";

  if (toolUpdateDelta && body) {
    return `${toolUpdateDelta}\n\n${body}`;
  }

  return toolUpdateDelta || body;
}

export function buildAcpPromptBlocks(
  context: PiInputContext,
  mode: "spawn" | "turn",
  toolUpdateDelta?: string,
): readonly AcpPromptBlock[] {
  const resolved = resolvePiRequest(context);

  const text =
    mode === "spawn" ? buildFlatPrompt(context) : buildLatestUserPrompt(context, toolUpdateDelta);

  const last = resolved.messages[resolved.messages.length - 1];
  const images = extractTrailingImages(last);
  const blocks: AcpPromptBlock[] = [];

  if (text) blocks.push(textPromptBlock(text));
  blocks.push(...images);

  return blocks;
}

/**
 * Extracts consecutive trailing `toolResult` messages added by pi since the last
 * assistant message (used to feed held-open MCP `tools/call` responses on handoff).
 */
export function extractTrailingToolResults(context: PiInputContext): readonly IncomingToolResult[] {
  const resolved = resolvePiRequest(context);
  const results: IncomingToolResult[] = [];

  for (let i = resolved.messages.length - 1; i >= 0; i--) {
    const msg = resolved.messages[i];

    if (!msg || msg.role !== "toolResult") break;
    results.push({
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
      text: renderToolResultText(msg),
      content: extractToolResultContent(msg),
      isError: msg.isError,
    });
  }

  return results.reverse();
}
