/**
 * ACP (Agent Client Protocol) JSON-RPC 2.0 wire protocol helpers for `agy acp`.
 */

import { PI_MCP_SERVER_NAME, PI_MCP_TOOL_PREFIX } from "./tool-mapping.ts";

export interface AcpUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly name?: string;
    readonly kind?: string;
    readonly mcpServerName?: string;
    readonly mcpToolName?: string;
    readonly _meta?: Record<string, unknown>;
    readonly args?: Record<string, unknown>;
  };
  readonly options?: readonly AcpPermissionOption[];
}

export interface AcpPermissionContext {
  /** Whether `session/new` has completed. Before that, always cancel. */
  readonly sessionReady: boolean;
  /** Whether an active prompt turn currently owns the session. */
  readonly hasActivePrompt: boolean;
  /** Currently advertised Pi MCP tool names (bare names, without prefix). */
  readonly allowedToolNames?: ReadonlySet<string>;
}

export interface AcpPromptTextBlock {
  readonly type: "text";
  readonly text: string;
}

export interface AcpPromptImageBlock {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export type AcpPromptBlock = AcpPromptTextBlock | AcpPromptImageBlock;

export function parseAcpLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function encodeJsonRpcRequest(
  id: number | string,
  method: string,
  params?: Record<string, unknown>,
): string {
  const payload: Record<string, unknown> = {
    jsonrpc: "2.0",
    id,
    method,
  };
  if (params !== undefined) {
    payload.params = params;
  }
  return JSON.stringify(payload) + "\n";
}

export function encodeJsonRpcResponse(
  id: number | string,
  result: Record<string, unknown>,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
}

export function encodeJsonRpcNotification(
  method: string,
  params?: Record<string, unknown>,
): string {
  const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (params !== undefined) payload.params = params;
  return JSON.stringify(payload) + "\n";
}

export function encodeJsonRpcError(
  id: number | string,
  code: number,
  message: string,
): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n";
}

function extractPiMcpToolIdentity(
  toolCall: AcpPermissionRequestParams["toolCall"],
): string | undefined {
  if (!toolCall) return undefined;
  const candidates: string[] = [];

  if (typeof toolCall.name === "string" && toolCall.name.length > 0) {
    if (!toolCall.name.startsWith(PI_MCP_TOOL_PREFIX)) {
      return undefined;
    }
    candidates.push(toolCall.name.slice(PI_MCP_TOOL_PREFIX.length));
  }

  if (typeof toolCall.mcpServerName === "string" || typeof toolCall.mcpToolName === "string") {
    if (toolCall.mcpServerName !== PI_MCP_SERVER_NAME || typeof toolCall.mcpToolName !== "string") {
      return undefined;
    }
    candidates.push(toolCall.mcpToolName);
  }

  const meta = toolCall._meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const metaServer = typeof meta.mcpServerName === "string" ? meta.mcpServerName : undefined;
    const metaTool = typeof meta.mcpToolName === "string" ? meta.mcpToolName : undefined;
    if (metaServer !== undefined || metaTool !== undefined) {
      if (metaServer !== PI_MCP_SERVER_NAME || metaTool === undefined) {
        return undefined;
      }
      candidates.push(metaTool);
    }
  }

  if (candidates.length === 0) return undefined;
  const first = candidates[0]!;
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
      (opt) => opt.kind === "reject_once" || opt.optionId === "deny" || opt.kind === "reject_always",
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
        opt.kind === "allow_once" ||
        (opt.optionId === "allow" && opt.kind !== "allow_always"),
    );
    return allowOnce?.optionId ?? pickReject();
  }

  return pickReject();
}

export function extractAcpUsage(raw: unknown): AcpUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const num = (key: string): number => (typeof obj[key] === "number" ? obj[key] : 0);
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

export function extractAcpContextUsage(update: Record<string, unknown>): AcpContextUsage | undefined {
  if (update.sessionUpdate !== "usage_update") return undefined;
  const { used, size } = update;
  if (typeof used !== "number" || typeof size !== "number") return undefined;
  return { used, size };
}
