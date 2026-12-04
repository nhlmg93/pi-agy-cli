/**
 * Resolves pi's Context / TranscriptContext (system prompt + active tools +
 * non-system messages), converts history into ACP prompt blocks (text + native
 * images) within `agy`'s 192 KB single-prompt limit, and extracts trailing tool
 * results (including native image blocks) for handoff episodes.
 */

import {
  getCurrentSystemPrompt,
  getCurrentTools,
  type Context as PiContext,
  type Message,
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
const MIN_HISTORY_HEADROOM_BYTES = 16_000;
const MIN_TRUNCATED_ENTRY_BYTES = 1_024;
const PRELUDE_ACK_SUFFIX = "\n\nReply with OK and wait for the next message.";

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

function truncateUtf8Bytes(text: string, maxBytes: number): string {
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
  if (typeof message.content === "string") {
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
  if (typeof message.content === "string") return message.content;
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
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }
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
  if (!message || typeof message.content === "string") return [];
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
    const rendered = renderLabeledMessage(historyMessages[i]!);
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

export function buildFlatPrompt(context: PiInputContext): string {
  const resolved = resolvePiRequest(context);
  const header = buildHeaderSections(resolved);
  const last = resolved.messages[resolved.messages.length - 1];
  const prior = last ? resolved.messages.slice(0, -1) : [];
  const liveSection = last ? renderLabeledMessage(last) : "";

  const fixedBytes =
    utf8Bytes(header.join("\n\n")) +
    (liveSection ? utf8Bytes(liveSection) + 2 : 0);
  const historyBudget = Math.max(0, REPLAY_BUDGET_BYTES - fixedBytes);
  const packedHistory = packHistoryNewestFirst(prior, historyBudget);

  const sections: string[] = [...header, ...packedHistory];
  if (liveSection) sections.push(liveSection);
  return sections.join("\n\n");
}

/**
 * Builds one or more ACP prompt turns for a `spawn` episode.
 * When system instructions + compacted tool schemas + live input would exceed
 * `REPLAY_BUDGET_BYTES` or starve history, instructions are sent first as
 * prelude prompt(s) so history and live input stay intact within `agy`'s
 * 192 KB single-prompt limit.
 */
export function buildSpawnPrompts(
  context: PiInputContext,
): readonly (readonly AcpPromptBlock[])[] {
  const resolved = resolvePiRequest(context);
  const headerText = buildHeaderSections(resolved).join("\n\n");
  const last = resolved.messages[resolved.messages.length - 1];
  const prior = last ? resolved.messages.slice(0, -1) : [];
  const liveSection = last ? renderLabeledMessage(last) : "";
  const images = extractTrailingImages(last);

  const headerBytes = utf8Bytes(headerText);
  const liveBytes = utf8Bytes(liveSection);
  const needsPrelude =
    headerBytes > 0 &&
    (headerBytes + liveBytes + 2 > REPLAY_BUDGET_BYTES ||
      (prior.length > 0 &&
        REPLAY_BUDGET_BYTES - headerBytes - liveBytes - 2 < MIN_HISTORY_HEADROOM_BYTES));

  if (!needsPrelude) {
    const text = buildFlatPrompt(context);
    const blocks: AcpPromptBlock[] = [];
    if (text) blocks.push({ type: "text", text });
    blocks.push(...images);
    return [blocks];
  }

  const maxChunkBytes = PRELUDE_CHUNK_BYTES - utf8Bytes(PRELUDE_ACK_SUFFIX);
  const preludeChunks = splitUtf8Chunks(headerText, maxChunkBytes).map(
    (chunk): readonly AcpPromptBlock[] => [{ type: "text", text: chunk + PRELUDE_ACK_SUFFIX }],
  );

  const historyBudget = Math.max(0, REPLAY_BUDGET_BYTES - liveBytes - 2);
  const packedHistory = packHistoryNewestFirst(prior, historyBudget);
  const finalSections: string[] = [...packedHistory];
  if (liveSection) finalSections.push(liveSection);
  const finalText = finalSections.join("\n\n");

  const finalBlocks: AcpPromptBlock[] = [];
  if (finalText) finalBlocks.push({ type: "text", text: finalText });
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
  if (text) blocks.push({ type: "text", text });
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
