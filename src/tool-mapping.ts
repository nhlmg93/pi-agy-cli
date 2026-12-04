/**
 * Tool naming and argument normalization between pi and our loopback MCP server
 * exposed to `agy acp`.
 */

import { createHash } from "node:crypto";
import type { JsonValue as PiJsonValue, Tool, ToolCall } from "@earendil-works/pi-ai";
import { Option, Schema } from "effect";

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);
const isString = Schema.is(Schema.String);

function toPiJsonValue(value: Schema.Json): PiJsonValue {
  if (Array.isArray(value)) {
    return value.map(toPiJsonValue);
  }

  if (isJsonObject(value)) {
    const entries: [string, PiJsonValue][] = [];

    for (const [key, child] of Object.entries(value)) {
      entries.push([key, toPiJsonValue(child)]);
    }

    return Object.fromEntries(entries);
  }

  return value;
}

function toolParametersToJson(parameters: Tool["parameters"]): Schema.Json {
  return Option.getOrElse(decodeJsonString(JSON.stringify(parameters)), (): Schema.Json => ({}));
}

export const PI_MCP_SERVER_NAME = "pi-tools";
export const PI_MCP_TOOL_PREFIX = `mcp_${PI_MCP_SERVER_NAME}_`;
export const PI_AWAIT_RESULT_TOOL = "pi_await_result";
export const PI_CALL_TOOL_NAME = "pi_call_tool";

/** Below agy's ~1,500-byte lazy-tool threshold so Pi tools stay eagerly visible. */
export const MAX_EAGER_BRIDGE_TOOL_BYTES = 1350;

export function toAgyMcpToolName(piName: string): string {
  return `${PI_MCP_TOOL_PREFIX}${piName}`;
}

export function fromAgyMcpToolName(agyName: string): string {
  if (agyName.startsWith(PI_MCP_TOOL_PREFIX)) {
    return agyName.slice(PI_MCP_TOOL_PREFIX.length);
  }

  return agyName;
}

export function isPiMcpToolName(agyName: string): boolean {
  return agyName.startsWith(PI_MCP_TOOL_PREFIX);
}

/**
 * `agy` injects a `toolSummary` field into MCP tool arguments for UI display.
 * Strip it unless the pi tool's schema explicitly declares `toolSummary`.
 */
export function sanitizeToolArguments(
  rawArgs: Schema.Json | undefined,
  declaredPropertyNames?: ReadonlySet<string>,
): ToolCall["arguments"] {
  const decoded = decodeJsonObject(rawArgs);

  if (Option.isNone(decoded)) {
    return {};
  }

  const entries: [string, PiJsonValue][] = [];

  for (const [key, value] of Object.entries(decoded.value)) {
    if (key === "toolSummary" && !declaredPropertyNames?.has("toolSummary")) {
      continue;
    }

    entries.push([key, toPiJsonValue(value)]);
  }

  return Object.fromEntries(entries);
}

export interface McpToolEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Schema.Json;
}

export interface CompactedToolResult {
  readonly entry: McpToolEntry;
  readonly compacted: boolean;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  if (maxChars <= 3) return text.slice(0, maxChars);

  return text.slice(0, maxChars - 3).trimEnd() + "...";
}

function compactSchemaDescriptions(schema: Schema.Json, maxPropDescChars: number): Schema.Json {
  if (Array.isArray(schema)) {
    return schema.map((item) => compactSchemaDescriptions(item, maxPropDescChars));
  }

  if (!isJsonObject(schema)) return schema;
  const entries: [string, Schema.Json][] = [];

  for (const [key, value] of Object.entries(schema)) {
    if (key === "description" && isString(value)) {
      if (maxPropDescChars > 0) {
        entries.push([key, truncateText(value, maxPropDescChars)]);
      }

      continue;
    }

    entries.push([key, compactSchemaDescriptions(value, maxPropDescChars)]);
  }

  return Object.fromEntries(entries);
}

function serializedByteLength(entry: McpToolEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/**
 * Compacts a Pi tool's MCP `tools/list` entry in up to two passes if its
 * serialized JSON exceeds `MAX_EAGER_BRIDGE_TOOL_BYTES`, preserving parameter
 * names, types, `required`, and `enum`.
 */
export function compactMcpToolDefinition(tool: Tool): CompactedToolResult {
  const inputSchema = toolParametersToJson(tool.parameters);

  const full: McpToolEntry = {
    name: tool.name,
    description: tool.description ?? "",
    inputSchema,
  };

  if (serializedByteLength(full) <= MAX_EAGER_BRIDGE_TOOL_BYTES) {
    return { entry: full, compacted: false };
  }

  const pass1: McpToolEntry = {
    name: tool.name,
    description: truncateText(tool.description ?? "", 180),
    inputSchema: compactSchemaDescriptions(inputSchema, 80),
  };

  if (serializedByteLength(pass1) <= MAX_EAGER_BRIDGE_TOOL_BYTES) {
    return { entry: pass1, compacted: true };
  }

  const pass2: McpToolEntry = {
    name: tool.name,
    description: truncateText(
      `${truncateText(tool.description ?? "", 72)} (see <harness_tool_instructions>)`,
      110,
    ),
    inputSchema: compactSchemaDescriptions(inputSchema, 0),
  };

  return { entry: pass2, compacted: true };
}

/**
 * Emits `<harness_tool_instructions>` containing full descriptions and schemas
 * for any tools that had to be compacted for `tools/list`.
 */
export function buildCompactedToolInstructions(tools: readonly Tool[]): string {
  const sections: string[] = [];

  for (const tool of tools) {
    const { compacted } = compactMcpToolDefinition(tool);

    if (!compacted) continue;
    sections.push(
      `### ${toAgyMcpToolName(tool.name)}\n${tool.description}\nParameters: ${JSON.stringify(tool.parameters)}`,
    );
  }

  if (sections.length === 0) return "";

  return `<harness_tool_instructions>\nFull details for compacted tools:\n\n${sections.join("\n\n")}\n</harness_tool_instructions>`;
}

export function computeToolDigest(tool: Tool): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.parameters,
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

export function snapshotToolDigests(tools: readonly Tool[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>();

  for (const tool of tools) {
    map.set(tool.name, computeToolDigest(tool));
  }

  return map;
}

/**
 * Computes a `<harness_tool_update>` delta when Pi's active tool list changes
 * mid-session. Newly added tools can be called via `mcp_pi-tools_pi_call_tool`.
 */
export function diffToolSnapshots(
  previous: ReadonlyMap<string, string>,
  nextTools: readonly Tool[],
): string {
  const nextMap = new Map<string, Tool>();

  for (const tool of nextTools) {
    nextMap.set(tool.name, tool);
  }

  const lines: string[] = [];

  for (const tool of nextTools) {
    const prevDigest = previous.get(tool.name);
    const nextDigest = computeToolDigest(tool);

    if (prevDigest === undefined) {
      lines.push(
        `- added ${tool.name} (invoke via ${toAgyMcpToolName(PI_CALL_TOOL_NAME)} with {"name":"${tool.name}","arguments":{...}}): ${truncateText(tool.description ?? "", 240)} | schema: ${JSON.stringify(tool.parameters)}`,
      );
    } else if (prevDigest !== nextDigest) {
      lines.push(
        `- updated ${tool.name}: ${truncateText(tool.description ?? "", 240)} | schema: ${JSON.stringify(tool.parameters)}`,
      );
    }
  }

  for (const prevName of previous.keys()) {
    if (!nextMap.has(prevName)) {
      lines.push(`- disabled ${prevName} (no longer available)`);
    }
  }

  if (lines.length === 0) return "";

  return `<harness_tool_update>\nActive Pi tools changed:\n${lines.join("\n")}\n</harness_tool_update>`;
}
