/**
 * A single scoped `agy acp` subprocess + its in-process loopback MCP server.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Tool } from "@earendil-works/pi-ai";
import { Effect, Option, Schema, Scope } from "effect";
import { buildAgyArgs, buildAgyEnv, type AgyLaunchSpec } from "./agy-cli.ts";
import {
  AcpSessionUpdateSchema,
  decodeAcpPermissionRequestParams,
  encodeJsonRpcError,
  encodeJsonRpcNotification,
  encodeJsonRpcRequest,
  encodeJsonRpcResponse,
  extractAcpContextUsage,
  extractAcpUsage,
  JsonRpcIdSchema,
  parseAcpLine,
  selectPermissionOptionId,
  type AcpContextUsage,
  type AcpPromptBlock,
  type AcpSessionUpdate,
  type AcpUsage,
  type JsonRpcId,
} from "./cli-protocol.ts";
import { AgyProcessError } from "./errors.ts";
import { startLoopbackMcpServer, type LoopbackMcpServer } from "./mcp-inband.ts";

export type { AcpSessionUpdate };

export interface AcpPromptOutcome {
  readonly stopReason: "stop" | "length" | "toolUse";
  readonly usage?: AcpUsage;
}

const AcpInboundMessageSchema = Schema.Struct({
  id: Schema.optional(JsonRpcIdSchema),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.JsonObject),
  result: Schema.optional(Schema.JsonObject),
  error: Schema.optional(Schema.Json),
});

const AcpUpdateNotificationParamsSchema = Schema.Struct({
  update: AcpSessionUpdateSchema,
});

const AcpErrorObjectSchema = Schema.Struct({
  message: Schema.String,
});

const AcpSessionNewResultSchema = Schema.Struct({
  sessionId: Schema.String,
});

const decodeInboundMessage = Schema.decodeUnknownOption(AcpInboundMessageSchema);

const decodeUpdateNotificationParams = Schema.decodeUnknownOption(
  AcpUpdateNotificationParamsSchema,
);

const decodeErrorObject = Schema.decodeUnknownOption(AcpErrorObjectSchema);
const decodeSessionNewResult = Schema.decodeUnknownOption(AcpSessionNewResultSchema);

export interface AgyProcessHandle {
  readonly id: string;
  readonly spec: AgyLaunchSpec;
  readonly sessionId: string;
  readonly child: ChildProcess;
  readonly mcp: LoopbackMcpServer;
  readonly startPrompt: (blocks: readonly AcpPromptBlock[]) => Promise<AcpPromptOutcome>;
  /** Switches the session to another agy model id (e.g. another effort variant). */
  readonly setModel: (agyModelId: string) => Promise<void>;
  /** Latest ACP `usage_update`, if agy has sent one. */
  readonly getContextUsage: () => AcpContextUsage | undefined;
  readonly cancelPrompt: () => void;
  readonly setUpdateListener: (cb: ((update: AcpSessionUpdate) => void) | undefined) => void;
  readonly setExitListener: (cb: ((err: AgyProcessError) => void) | undefined) => void;
  readonly getStderr: () => string;
  readonly close: Effect.Effect<void>;
}

interface PendingRpc {
  readonly resolve: (result: Schema.JsonObject) => void;
  readonly reject: (err: AgyProcessError) => void;
}

let nextProcessId = 1;

function mapAcpStopReason(raw: Schema.Json | undefined): "stop" | "length" | "toolUse" {
  if (raw === "max_tokens") return "length";

  if (raw === "tool_use") return "toolUse";

  return "stop";
}

const MAX_STDERR_BYTES = 64 * 1024;

function redactStderr(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bya29\.[A-Za-z0-9._~+/=-]+/g, "ya29.[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza[REDACTED]")
    .replace(
      /([?&](?:code|token|access_token|refresh_token|client_secret|key)=)[^&\s]+/gi,
      "$1[REDACTED]",
    );
}

function appendStderrTail(current: string, chunk: string): string {
  const combined = current + chunk;

  if (combined.length <= MAX_STDERR_BYTES) return combined;

  return combined.slice(combined.length - MAX_STDERR_BYTES);
}

export function killProcessGroup(child: ChildProcess): void {
  if (child.killed) return;
  const pid = child.pid;

  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGTERM");

      const timer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Process group already exited.
        }
      }, 1500);

      timer.unref();

      return;
    } catch {
      // Fall through to direct child kill.
    }
  }

  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

export function spawnAgyProcess(
  spec: AgyLaunchSpec,
  initialTools: readonly Tool[] = [],
): Effect.Effect<AgyProcessHandle, AgyProcessError, Scope.Scope> {
  return Effect.gen(function* () {
    const mcp = yield* startLoopbackMcpServer(initialTools);

    const handle = yield* Effect.acquireRelease(
      Effect.callback<AgyProcessHandle, AgyProcessError>((resume) => {
        const id = `agy-${nextProcessId++}`;
        const args = buildAgyArgs(spec);

        const child = spawn(spec.binary, [...args], {
          cwd: spec.cwd,
          env: buildAgyEnv(),
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });

        let stderrBuffer = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderrBuffer = appendStderrTail(stderrBuffer, redactStderr(chunk.toString("utf8")));
        });

        let rpcSeq = 1;
        const pendingRpc = new Map<JsonRpcId, PendingRpc>();
        let updateListener: ((update: AcpSessionUpdate) => void) | undefined;
        let exitListener: ((err: AgyProcessError) => void) | undefined;
        let contextUsage: AcpContextUsage | undefined;
        let sessionReady = false;
        let activePromptCount = 0;
        let closed = false;

        const writeRaw = (payload: string): void => {
          if (!child.stdin || child.stdin.destroyed) return;
          child.stdin.write(payload);
        };

        const sendRequest = (
          method: string,
          params?: Schema.JsonObject,
        ): Promise<Schema.JsonObject> =>
          new Promise((resolve, reject) => {
            if (closed || !child.stdin || child.stdin.destroyed) {
              reject(
                new AgyProcessError({ message: "agy acp stdin is closed", stderr: stderrBuffer }),
              );

              return;
            }

            const reqId = rpcSeq++;
            pendingRpc.set(reqId, { resolve, reject });
            writeRaw(encodeJsonRpcRequest(reqId, method, params));
          });

        const failAllPending = (err: AgyProcessError): void => {
          for (const entry of pendingRpc.values()) {
            entry.reject(err);
          }

          pendingRpc.clear();
        };

        child.once("error", (err) => {
          closed = true;
          const procErr = new AgyProcessError({ message: err.message, stderr: stderrBuffer });
          failAllPending(procErr);
          exitListener?.(procErr);
        });

        child.once("exit", (code) => {
          closed = true;

          const procErr = new AgyProcessError({
            message: `agy acp exited with code ${code ?? "null"}`,
            exitCode: code,
            stderr: stderrBuffer,
          });

          failAllPending(procErr);

          if (code && code !== 0) {
            exitListener?.(procErr);
          }
        });

        const rl = child.stdout ? createInterface({ input: child.stdout }) : undefined;
        rl?.on("line", (line) => {
          const parsed = parseAcpLine(line);

          if (!parsed) return;
          const decodedMsg = decodeInboundMessage(parsed);

          if (Option.isNone(decodedMsg)) return;
          const msg = decodedMsg.value;

          // Incoming notification from agy acp
          if (msg.method !== undefined && msg.id === undefined) {
            if (msg.method === "session/update") {
              const decodedParams = decodeUpdateNotificationParams(msg.params);

              if (Option.isSome(decodedParams)) {
                const update = decodedParams.value.update;
                contextUsage = extractAcpContextUsage(update) ?? contextUsage;
                updateListener?.(update);
              }
            }

            return;
          }

          // Incoming JSON-RPC request from agy acp (e.g. session/request_permission)
          if (msg.method !== undefined && msg.id !== undefined) {
            if (msg.method === "session/request_permission") {
              const params = Option.getOrElse(
                decodeAcpPermissionRequestParams(msg.params),
                () => ({}),
              );

              const optionId = selectPermissionOptionId(params, {
                sessionReady,
                hasActivePrompt: activePromptCount > 0,
                allowedToolNames: mcp.getAdvertisedToolNames(),
              });

              writeRaw(
                encodeJsonRpcResponse(msg.id, {
                  outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
                }),
              );
            } else {
              writeRaw(
                encodeJsonRpcError(msg.id, -32601, `Unsupported agent request: ${msg.method}`),
              );
            }

            return;
          }

          // Response to one of our JSON-RPC requests
          if (msg.id !== undefined) {
            const pending = pendingRpc.get(msg.id);

            if (!pending) return;
            pendingRpc.delete(msg.id);

            if (msg.error !== undefined) {
              const decodedErr = decodeErrorObject(msg.error);

              const errMessage = Option.isSome(decodedErr)
                ? decodedErr.value.message
                : JSON.stringify(msg.error);

              pending.reject(new AgyProcessError({ message: errMessage, stderr: stderrBuffer }));
            } else {
              pending.resolve(msg.result ?? {});
            }
          }
        });

        const close = Effect.sync(() => {
          closed = true;
          rl?.close();
          killProcessGroup(child);
        });

        // Perform ACP handshake: initialize -> session/new -> set_model (effort variant)
        void (async () => {
          try {
            await sendRequest("initialize", {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: "pi-agy-cli", version: "0.1.0" },
            });

            const newRes = await sendRequest("session/new", {
              cwd: spec.cwd,
              mcpServers: [mcp.mcpServerConfig],
            });

            const decodedSession = decodeSessionNewResult(newRes);
            const sessionId = Option.isSome(decodedSession) ? decodedSession.value.sessionId : "";

            if (!sessionId) {
              throw new AgyProcessError({
                message: "agy acp session/new did not return a sessionId",
                stderr: stderrBuffer,
              });
            }

            await sendRequest("session/set_model", {
              sessionId,
              modelId: spec.agyModelId,
            });
            sessionReady = true;

            resume(
              Effect.succeed({
                id,
                spec,
                sessionId,
                child,
                mcp,
                startPrompt: async (blocks) => {
                  activePromptCount++;

                  try {
                    const res = await sendRequest("session/prompt", {
                      sessionId,
                      prompt: blocks,
                    });

                    return {
                      stopReason: mapAcpStopReason(res.stopReason),
                      usage: extractAcpUsage(res.usage),
                    };
                  } finally {
                    activePromptCount = Math.max(0, activePromptCount - 1);
                  }
                },
                setModel: async (agyModelId) => {
                  await sendRequest("session/set_model", { sessionId, modelId: agyModelId });
                },
                getContextUsage: () => contextUsage,
                cancelPrompt: () => {
                  writeRaw(encodeJsonRpcNotification("session/cancel", { sessionId }));
                },
                setUpdateListener: (cb) => {
                  updateListener = cb;
                },
                setExitListener: (cb) => {
                  exitListener = cb;
                },
                getStderr: () => stderrBuffer,
                close,
              }),
            );
          } catch (err) {
            rl?.close();
            killProcessGroup(child);

            const procErr =
              err instanceof AgyProcessError
                ? err
                : new AgyProcessError({
                    message: err instanceof Error ? err.message : String(err),
                    stderr: stderrBuffer,
                  });

            resume(Effect.fail(procErr));
          }
        })();
      }),
      (h) => h.close,
    );

    return handle;
  });
}
