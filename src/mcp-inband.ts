/**
 * In-process loopback Streamable HTTP MCP server for `agy acp`.
 *
 * Exposes pi's active tools via `session/new`'s `mcpServers` config with zero
 * extra child processes. When `agy` calls `tools/call`, the HTTP request is
 * held open (with SSE keepalives when accepted, and automatic long-tool relay
 * via `pi_await_result` after `relayAfterMs`) while pi executes the tool
 * natively, then answered during the next `handoff` episode.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { Effect, Scope } from "effect";
import { AgyProcessError } from "./errors.ts";
import {
  compactMcpToolDefinition,
  PI_AWAIT_RESULT_TOOL,
  PI_CALL_TOOL_NAME,
  PI_MCP_SERVER_NAME,
  sanitizeToolArguments,
  toAgyMcpToolName,
  type McpToolEntry,
} from "./tool-mapping.ts";

const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;
const SSE_KEEPALIVE_MS = 15_000;
const DEFAULT_RELAY_AFTER_MS = 85_000;

export type McpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface HeldToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: ToolCall["arguments"];
}

export interface LoopbackMcpServer {
  readonly url: string;
  readonly mcpServerConfig: {
    readonly type: "http";
    readonly name: string;
    readonly url: string;
    readonly headers: readonly { readonly name: string; readonly value: string }[];
  };
  readonly setTools: (tools: readonly Tool[]) => void;
  readonly getAdvertisedToolNames: () => ReadonlySet<string>;
  readonly setOnToolCall: (cb: ((call: HeldToolCall) => void) | undefined) => void;
  readonly resolveToolCall: (
    id: string,
    content: string | readonly McpContentBlock[],
    isError?: boolean,
    suffix?: string,
  ) => boolean;
  readonly hasPendingToolCalls: () => boolean;
  readonly pendingToolCallIds: () => readonly string[];
  readonly unref: () => void;
  readonly ref: () => void;
  readonly close: () => Promise<void>;
}

interface ActiveHttpWaiter {
  readonly res: ServerResponse;
  readonly jsonRpcId: unknown;
  readonly useSse: boolean;
  keepaliveTimer?: ReturnType<typeof setInterval>;
  relayTimer?: ReturnType<typeof setTimeout>;
}

interface ResolvedPayload {
  readonly content: readonly McpContentBlock[];
  readonly isError: boolean;
}

interface PendingCallRecord {
  readonly callId: string;
  readonly toolName: string;
  waiter?: ActiveHttpWaiter;
  /** Set when Pi resolved the call while `agy` had not yet polled `pi_await_result`. */
  bufferedResult?: ResolvedPayload;
  /** True while Pi still owes a `resolveToolCall` for this callId. */
  awaitingPiResult: boolean;
}

const BUILTIN_BRIDGE_TOOLS: readonly McpToolEntry[] = [
  {
    name: PI_AWAIT_RESULT_TOOL,
    description:
      "Wait for and retrieve the result of a long-running Pi tool call that returned a relay handle.",
    inputSchema: {
      type: "object",
      properties: {
        call_id: { type: "string", description: "The relayed Pi tool call ID to wait for." },
      },
      required: ["call_id"],
    },
  },
  {
    name: PI_CALL_TOOL_NAME,
    description:
      "Invoke a Pi tool by name (used for tools added or updated mid-session in <harness_tool_update>).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Bare Pi tool name." },
        arguments: { type: "object", description: "Tool arguments object." },
      },
      required: ["name"],
    },
  },
];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLength = Number.parseInt(req.headers["content-length"] ?? "", 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_MCP_BODY_BYTES) {
      reject(new Error("BODY_TOO_LARGE"));
      return;
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_MCP_BODY_BYTES) {
        req.destroy();
        reject(new Error("BODY_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}

function stopWaiterTimers(waiter: ActiveHttpWaiter): void {
  if (waiter.keepaliveTimer) {
    clearInterval(waiter.keepaliveTimer);
    waiter.keepaliveTimer = undefined;
  }
  if (waiter.relayTimer) {
    clearTimeout(waiter.relayTimer);
    waiter.relayTimer = undefined;
  }
}

function deliverWaiterPayload(waiter: ActiveHttpWaiter, payload: unknown): boolean {
  stopWaiterTimers(waiter);
  const { res } = waiter;
  if (res.writableEnded || res.destroyed) return false;
  if (waiter.useSse) {
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    res.end();
  } else {
    writeJson(res, 200, payload);
  }
  return true;
}

function extractDeclaredProperties(schema: unknown): ReadonlySet<string> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return new Set();
  const props = (schema as Record<string, unknown>).properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return new Set();
  return new Set(Object.keys(props));
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeContentBlocks(
  content: string | readonly McpContentBlock[],
  suffix?: string,
): readonly McpContentBlock[] {
  const blocks: McpContentBlock[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : content.length > 0
        ? [...content]
        : [{ type: "text", text: "" }];
  if (suffix) {
    blocks.push({ type: "text", text: suffix });
  }
  return blocks;
}

export function startLoopbackMcpServer(
  initialTools: readonly Tool[] = [],
  options?: { readonly relayAfterMs?: number },
): Effect.Effect<LoopbackMcpServer, AgyProcessError, Scope.Scope> {
  const relayAfterMs = options?.relayAfterMs ?? DEFAULT_RELAY_AFTER_MS;

  return Effect.acquireRelease(
    Effect.callback<LoopbackMcpServer, AgyProcessError>((resume) => {
      const token = randomBytes(16).toString("hex");
      const bearerSecret = randomBytes(16).toString("hex");
      const expectedAuth = `Bearer ${bearerSecret}`;
      const mcpPath = `/mcp/${token}`;

      let currentTools: readonly Tool[] = initialTools;
      let onToolCall: ((call: HeldToolCall) => void) | undefined;
      let callSeq = 1;
      const records = new Map<string, PendingCallRecord>();
      const openSockets = new Set<Socket>();

      const attachWaiter = (
        record: PendingCallRecord,
        req: IncomingMessage,
        res: ServerResponse,
        jsonRpcId: unknown,
      ): void => {
        const accept = String(req.headers.accept ?? "");
        const useSse = accept.includes("text/event-stream");
        if (useSse) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(": connected\n\n");
        }

        const waiter: ActiveHttpWaiter = { res, jsonRpcId, useSse };
        if (useSse) {
          waiter.keepaliveTimer = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(": keepalive\n\n");
            }
          }, SSE_KEEPALIVE_MS);
          waiter.keepaliveTimer.unref();
        }

        if (relayAfterMs > 0) {
          waiter.relayTimer = setTimeout(() => {
            if (record.waiter !== waiter) return;
            record.waiter = undefined;
            deliverWaiterPayload(waiter, {
              jsonrpc: "2.0",
              id: jsonRpcId,
              result: {
                content: [
                  {
                    type: "text",
                    text: `Tool call ${record.callId} (${record.toolName}) is still running in Pi. Call ${toAgyMcpToolName(PI_AWAIT_RESULT_TOOL)} with {"call_id":"${record.callId}"} to wait for and retrieve its result.`,
                  },
                ],
                isError: false,
              },
            });
          }, relayAfterMs);
          waiter.relayTimer.unref();
        }

        record.waiter = waiter;
        res.once("close", () => {
          stopWaiterTimers(waiter);
          if (record.waiter === waiter) {
            record.waiter = undefined;
          }
        });
      };

      const server: Server = createServer((req, res) => {
        if (req.url !== mcpPath) {
          writeJson(res, 404, { error: "not found" });
          return;
        }

        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (!constantTimeEquals(authHeader, expectedAuth)) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }

        if (req.method === "DELETE") {
          res.writeHead(200, { connection: "close" });
          res.end();
          return;
        }

        if (req.method !== "POST") {
          writeJson(res, 405, { error: "method not allowed" });
          return;
        }

        void readBody(req)
          .then((raw) => {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              writeJson(res, 400, { error: "invalid json" });
              return;
            }

            const method = typeof msg.method === "string" ? msg.method : "";
            const id = msg.id;

            if (method === "initialize") {
              writeJson(res, 200, {
                jsonrpc: "2.0",
                id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: { listChanged: true } },
                  serverInfo: { name: PI_MCP_SERVER_NAME, version: "0.2.0" },
                },
              });
              return;
            }

            if (method.startsWith("notifications/")) {
              res.writeHead(202, { connection: "close" });
              res.end();
              return;
            }

            if (method === "tools/list") {
              const tools: McpToolEntry[] = [
                ...currentTools.map((tool) => compactMcpToolDefinition(tool).entry),
                ...BUILTIN_BRIDGE_TOOLS,
              ];
              writeJson(res, 200, { jsonrpc: "2.0", id, result: { tools } });
              return;
            }

            if (method === "tools/call") {
              const params = (msg.params ?? {}) as Record<string, unknown>;
              const rawName = typeof params.name === "string" ? params.name : "";

              // Handle long-running tool relay polling internally without bothering Pi.
              if (rawName === PI_AWAIT_RESULT_TOOL) {
                const rawArgs =
                  params.arguments && typeof params.arguments === "object"
                    ? (params.arguments as Record<string, unknown>)
                    : {};
                const targetCallId = typeof rawArgs.call_id === "string" ? rawArgs.call_id : "";
                const record = records.get(targetCallId);
                if (!record) {
                  writeJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [
                        { type: "text", text: `Unknown or already delivered call_id: ${targetCallId}` },
                      ],
                      isError: true,
                    },
                  });
                  return;
                }
                if (record.bufferedResult) {
                  const delivered = record.bufferedResult;
                  records.delete(targetCallId);
                  writeJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: delivered.content,
                      isError: delivered.isError,
                    },
                  });
                  return;
                }
                if (record.waiter) {
                  writeJson(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    result: {
                      content: [
                        { type: "text", text: `call_id ${targetCallId} already has an active waiter.` },
                      ],
                      isError: true,
                    },
                  });
                  return;
                }
                attachWaiter(record, req, res, id);
                return;
              }

              // Unwrap dynamic tool escape hatch `pi_call_tool`.
              let targetName = rawName;
              let targetRawArgs = params.arguments;
              if (rawName === PI_CALL_TOOL_NAME) {
                const wrapperArgs =
                  params.arguments && typeof params.arguments === "object"
                    ? (params.arguments as Record<string, unknown>)
                    : {};
                targetName = typeof wrapperArgs.name === "string" ? wrapperArgs.name : "";
                targetRawArgs = wrapperArgs.arguments ?? {};
              }

              const toolDef = currentTools.find((t) => t.name === targetName);
              if (!toolDef) {
                writeJson(res, 200, {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: `Tool not found or disabled: ${targetName}` }],
                    isError: true,
                  },
                });
                return;
              }

              const declaredProps = extractDeclaredProperties(toolDef.parameters);
              const args = sanitizeToolArguments(targetRawArgs, declaredProps);
              const callId = `pi-mcp-${callSeq++}`;

              if (!onToolCall) {
                writeJson(res, 200, {
                  jsonrpc: "2.0",
                  id,
                  result: {
                    content: [{ type: "text", text: "No active episode to execute tool call." }],
                    isError: true,
                  },
                });
                return;
              }

              const record: PendingCallRecord = {
                callId,
                toolName: targetName,
                awaitingPiResult: true,
              };
              records.set(callId, record);
              attachWaiter(record, req, res, id);
              onToolCall({ id: callId, name: targetName, arguments: args });
              return;
            }

            writeJson(res, 200, { jsonrpc: "2.0", id, result: {} });
          })
          .catch((err: unknown) => {
            if (!res.writableEnded && !res.destroyed) {
              if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
                writeJson(res, 413, { error: "payload too large" });
              } else {
                res.writeHead(500, { connection: "close" });
                res.end();
              }
            }
          });
      });

      server.on("connection", (socket) => {
        socket.unref();
        openSockets.add(socket);
        socket.once("close", () => {
          openSockets.delete(socket);
        });
      });

      server.once("error", (err) => {
        resume(Effect.fail(new AgyProcessError({ message: `MCP server error: ${err.message}` })));
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          server.close();
          resume(Effect.fail(new AgyProcessError({ message: "Failed to bind loopback MCP port" })));
          return;
        }
        const url = `http://127.0.0.1:${addr.port}${mcpPath}`;

        const close = (): Promise<void> =>
          new Promise((resolveClose) => {
            for (const record of records.values()) {
              if (record.waiter) {
                deliverWaiterPayload(record.waiter, {
                  jsonrpc: "2.0",
                  id: record.waiter.jsonRpcId,
                  result: {
                    content: [{ type: "text", text: "Session closed." }],
                    isError: true,
                  },
                });
                record.waiter = undefined;
              }
            }
            records.clear();
            for (const socket of openSockets) {
              socket.destroy();
            }
            openSockets.clear();
            server.close(() => resolveClose());
          });

        resume(
          Effect.succeed({
            url,
            mcpServerConfig: {
              type: "http",
              name: PI_MCP_SERVER_NAME,
              url,
              headers: [{ name: "Authorization", value: expectedAuth }],
            },
            setTools: (tools) => {
              currentTools = tools;
            },
            getAdvertisedToolNames: () => {
              const names = new Set<string>([PI_AWAIT_RESULT_TOOL, PI_CALL_TOOL_NAME]);
              for (const tool of currentTools) {
                names.add(tool.name);
              }
              return names;
            },
            setOnToolCall: (cb) => {
              onToolCall = cb;
            },
            resolveToolCall: (callId, content, isError = false, suffix) => {
              const record = records.get(callId);
              if (!record || !record.awaitingPiResult) return false;
              record.awaitingPiResult = false;
              const blocks = normalizeContentBlocks(content, suffix);

              if (record.waiter) {
                const waiter = record.waiter;
                record.waiter = undefined;
                records.delete(callId);
                return deliverWaiterPayload(waiter, {
                  jsonrpc: "2.0",
                  id: waiter.jsonRpcId,
                  result: {
                    content: blocks,
                    isError,
                  },
                });
              }

              // Relayed call: hold result until agy polls `pi_await_result`.
              record.bufferedResult = { content: blocks, isError };
              return true;
            },
            hasPendingToolCalls: () => {
              for (const record of records.values()) {
                if (record.awaitingPiResult) return true;
              }
              return false;
            },
            pendingToolCallIds: () => {
              const ids: string[] = [];
              for (const record of records.values()) {
                if (record.awaitingPiResult) ids.push(record.callId);
              }
              return ids;
            },
            unref: () => {
              server.unref();
            },
            ref: () => {
              server.ref();
            },
            close,
          }),
        );
      });
    }),
    (mcp) => Effect.promise(() => mcp.close()),
  );
}
