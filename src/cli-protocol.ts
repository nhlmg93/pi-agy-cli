/**
 * ACP (Agent Client Protocol) JSON-RPC 2.0 wire protocol helpers for `agy acp`.
 */

import { Option, Schema } from "effect";
import { PI_MCP_SERVER_NAME, PI_MCP_TOOL_PREFIX } from "./tool-mapping.ts";

export const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number]);

export type JsonRpcId = Schema.Schema.Type<typeof JsonRpcIdSchema>;

export const AcpChunkContentSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
});

export const AcpSessionUpdateSchema = Schema.Struct({
  sessionUpdate: Schema.optional(Schema.String),
  content: Schema.optional(Schema.Json),
  used: Schema.optional(Schema.Number),
  size: Schema.optional(Schema.Number),
});

export type AcpSessionUpdate = Schema.Schema.Type<typeof AcpSessionUpdateSchema>;

export interface AcpUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
}

export const AcpPermissionOptionSchema = Schema.Struct({
  optionId: Schema.String,
  name: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
});

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export const AcpPermissionToolCallSchema = Schema.Struct({
  toolCallId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  mcpServerName: Schema.optional(Schema.String),
  mcpToolName: Schema.optional(Schema.String),
  _meta: Schema.optional(Schema.JsonObject),
  args: Schema.optional(Schema.JsonObject),
  rawInput: Schema.optional(Schema.JsonObject),
});

export const AcpPermissionRequestParamsSchema = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  toolCall: Schema.optional(AcpPermissionToolCallSchema),
  options: Schema.optional(Schema.Array(AcpPermissionOptionSchema)),
});

export interface AcpPermissionRequestParams {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly name?: string;
    readonly kind?: string;
    readonly mcpServerName?: string;
    readonly mcpToolName?: string;
    readonly _meta?: Schema.JsonObject;
    readonly args?: Schema.JsonObject;
    readonly rawInput?: Schema.JsonObject;
  };
  readonly options?: readonly AcpPermissionOption[];
}

export const decodeAcpPermissionRequestParams = Schema.decodeUnknownOption(
  AcpPermissionRequestParamsSchema,
);

const decodeAcpLineJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);
const isString = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Number);

export interface AcpPermissionContext {
  /** Whether `session/new` has completed. Before that, always cancel. */
  readonly sessionReady: boolean;
  /** Whether an active prompt turn currently owns the session. */
  readonly hasActivePrompt: boolean;
  /** Currently advertised Pi MCP tool names (bare names, without prefix). */
  readonly allowedToolNames?: ReadonlySet<string>;
}

export type AcpPromptTextBlock = {
  readonly type: "text";
  readonly text: string;
};

export type AcpPromptImageBlock = {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
};

export type AcpPromptBlock = AcpPromptTextBlock | AcpPromptImageBlock;

export function parseAcpLine(line: string): Schema.JsonObject | null {
  const trimmed = line.trim();

  if (!trimmed || !trimmed.startsWith("{")) return null;

  return Option.getOrNull(decodeAcpLineJson(trimmed));
}

export function encodeJsonRpcRequest(
  id: JsonRpcId,
  method: string,
  params?: Schema.JsonObject,
): string {
  const payload =
    params !== undefined ? { jsonrpc: "2.0", id, method, params } : { jsonrpc: "2.0", id, method };

  return JSON.stringify(payload) + "\n";
}

export function encodeJsonRpcResponse(id: JsonRpcId, result: Schema.JsonObject): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
}

export function encodeJsonRpcNotification(method: string, params?: Schema.JsonObject): string {
  const payload =
    params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };

  return JSON.stringify(payload) + "\n";
}

export function encodeJsonRpcError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n";
}

/** Generic MCP dispatch tool name used by agy >= 1.5.26 in permission requests. */
const AGY_GENERIC_MCP_TOOL_NAME = "call_mcp_tool";

function extractPiMcpToolIdentity(
  toolCall: AcpPermissionRequestParams["toolCall"],
): string | undefined {
  if (!toolCall) return undefined;
  const candidates: string[] = [];

  if (toolCall.name === AGY_GENERIC_MCP_TOOL_NAME) {
    // agy >= 1.5.26: generic `call_mcp_tool` wrapper; the target MCP server and
    // tool live in `args` / `rawInput` as `ServerName` / `ToolName`.
    const inputs = [toolCall.args, toolCall.rawInput].filter(
      (input): input is Schema.JsonObject => input !== undefined,
    );

    if (inputs.length === 0) return undefined;

    for (const input of inputs) {
      const server = isString(input.ServerName) ? input.ServerName : undefined;
      const tool = isString(input.ToolName) ? input.ToolName : undefined;

      if (server !== PI_MCP_SERVER_NAME || tool === undefined || tool.length === 0) {
        return undefined;
      }

      candidates.push(tool);
    }
  } else if (toolCall.name !== undefined && toolCall.name.length > 0) {
    if (!toolCall.name.startsWith(PI_MCP_TOOL_PREFIX)) {
      return undefined;
    }

    candidates.push(toolCall.name.slice(PI_MCP_TOOL_PREFIX.length));
  }

  if (toolCall.mcpServerName !== undefined || toolCall.mcpToolName !== undefined) {
    if (toolCall.mcpServerName !== PI_MCP_SERVER_NAME || toolCall.mcpToolName === undefined) {
      return undefined;
    }

    candidates.push(toolCall.mcpToolName);
  }

  const meta = toolCall._meta;

  if (meta !== undefined) {
    const metaServer = isString(meta.mcpServerName) ? meta.mcpServerName : undefined;
    const metaTool = isString(meta.mcpToolName) ? meta.mcpToolName : undefined;

    if (metaServer !== undefined || metaTool !== undefined) {
      if (metaServer !== PI_MCP_SERVER_NAME || metaTool === undefined) {
        return undefined;
      }

      candidates.push(metaTool);
    }
  }

  if (candidates.length === 0) return undefined;
  const first = candidates[0];

  if (!first || candidates.some((c) => c !== first)) return undefined;

  return first;
}

/**
 * Fail-closed permission gate for `session/request_permission`:
 * - Returns `undefined` (caller sends `cancelled`) before `session/new` completes.
 * - Rejects (`reject_once`) when no active turn owns the session.
 * - Grants `allow_once` (never `allow_always`) only when structured tool metadata
 *   unambiguously identifies a `pi-tools` MCP tool in the advertised set.
 * - Rejects all native `agy` built-in tools so pi remains the sole tool executor.
 */
export function selectPermissionOptionId(
  params: AcpPermissionRequestParams,
  context?: AcpPermissionContext,
): string | undefined {
  const options = params.options ?? [];

  if (context && !context.sessionReady) {
    return undefined;
  }

  const pickReject = (): string | undefined => {
    const deny = options.find(
      (opt) =>
        opt.kind === "reject_once" || opt.optionId === "deny" || opt.kind === "reject_always",
    );

    return deny?.optionId;
  };

  if (context && !context.hasActivePrompt) {
    return pickReject();
  }

  const piToolName = extractPiMcpToolIdentity(params.toolCall);

  const isAllowed =
    piToolName !== undefined &&
    (context?.allowedToolNames === undefined || context.allowedToolNames.has(piToolName));

  if (isAllowed) {
    const allowOnce = options.find(
      (opt) =>
        opt.kind === "allow_once" || (opt.optionId === "allow" && opt.kind !== "allow_always"),
    );

    return allowOnce?.optionId ?? pickReject();
  }

  return pickReject();
}

export function extractAcpUsage(raw: Schema.Json | undefined): AcpUsage | undefined {
  const decoded = decodeJsonObject(raw);

  if (Option.isNone(decoded)) return undefined;
  const obj = decoded.value;

  const num = (key: string): number => {
    const value = obj[key];

    return isNumber(value) ? value : 0;
  };

  return {
    inputTokens: num("inputTokens"),
    outputTokens: num("outputTokens"),
    cachedReadTokens: num("cachedReadTokens"),
    cachedWriteTokens: num("cachedWriteTokens"),
    thoughtTokens: num("thoughtTokens"),
    totalTokens: num("totalTokens"),
  };
}

/**
 * Context occupancy from an ACP `usage_update` session update. `used` is the
 * size of the context at agy's latest model call; `size` is the window.
 * Unlike `session/prompt` usage, it is not summed across the calls of a prompt.
 */
export interface AcpContextUsage {
  readonly used: number;
  readonly size: number;
}

export function extractAcpContextUsage(update: AcpSessionUpdate): AcpContextUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const { used, size } = update;

  if (used === undefined || size === undefined) return undefined;

  return { used, size };
}
