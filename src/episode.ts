/**
 * Episode orchestration: one pi model call over `agy acp`.
 *
 * - `spawn`: launch fresh `agy acp` + loopback MCP server, import pi history
 * - `turn`: reuse warm parked `agy acp` process for the next user message
 * - `handoff`: answer held-open MCP `tools/call` requests with pi's tool results
 *   and resume streaming the in-flight `session/prompt`
 */

import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { Effect, Option, Schema } from "effect";
import type { AcpPromptOutcome, AcpSessionUpdate } from "./agy-process.ts";
import type { ParkedProcess, ProcessPool } from "./agy-process-pool.ts";
import { AcpChunkContentSchema } from "./cli-protocol.ts";
import { decideEpisodeMode } from "./episode-mode.ts";
import { AgyAbortedError, AgyProcessError, type AgyTimeoutError } from "./errors.ts";
import { createEventBridge, type EventBridge } from "./event-bridge.ts";
import type { HeldToolCall } from "./mcp-inband.ts";
import {
  buildAcpPromptBlocks,
  buildSpawnPrompts,
  computeHistoryHash,
  exceedsHandoffResultLimit,
  estimateReplayTokens,
  extractHandoffInput,
  historyHashOfPrefix,
  MAX_HANDOFF_RESULT_BYTES,
  resolvePiRequest,
  type PiInputContext,
} from "./pi-context.ts";
import type { ProviderSettings } from "./provider-env.ts";
import {
  readSessionCursors,
  readSessionTurnTelemetry,
  resolveAgyAppDataDir,
} from "./session-db.ts";
import { resolveAgyModelId } from "./thinking-config.ts";
import { diffToolSnapshots, snapshotToolDigests } from "./tool-mapping.ts";
import { recordSpan } from "./tracing.ts";

/** Brief window to coalesce simultaneous parallel MCP `tools/call` invocations. */
const TOOL_BATCH_WINDOW_MS = 25;

/** How long agy gets to end a cancelled ACP turn before the process is retired. */
const CANCEL_SETTLE_MS = 3_000;

/** Vendor of an agy model id (`gemini`, `claude`, `gpt`); sessions only switch models within one. */
export function agyModelVendor(agyModelId: string): string {
  return agyModelId.split("-")[0] ?? agyModelId;
}

/** Resolves true once `promise` settles, or false after `ms`. */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();

    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };

    promise.then(done, done);
  });
}

export interface EpisodeRequest {
  readonly stream: AssistantMessageEventStream;
  readonly model: Model<Api>;
  readonly bridge?: EventBridge;
  readonly context: PiInputContext;
  readonly options?: SimpleStreamOptions;
  readonly settings: ProviderSettings;
  readonly pool: ProcessPool;
}

const decodeChunkContent = Schema.decodeUnknownOption(AcpChunkContentSchema);

function extractChunkText(update: AcpSessionUpdate): string | undefined {
  const decoded = decodeChunkContent(update.content);

  return Option.isSome(decoded) ? decoded.value.text : undefined;
}

export function runEpisode(
  request: EpisodeRequest,
): Effect.Effect<void, AgyProcessError | AgyAbortedError | AgyTimeoutError> {
  const sessionKey = request.options?.sessionId ?? "default";

  return request.pool.withSessionLease(
    sessionKey,
    Effect.gen(function* () {
      if (request.options?.signal?.aborted) {
        return yield* Effect.interrupt;
      }

      const startMs = Date.now();
      const cwd = process.cwd();
      const agyModelId = resolveAgyModelId(request.model, request.options?.reasoning);
      const resolved = resolvePiRequest(request.context);
      const tools = resolved.tools;
      // Tool results for held calls, plus any user messages pi queued while the
      // tools ran. Steering rides with the results so the warm agy keeps its turn.
      // pi's whole conversation, as a spawn would replay it. agy only reports
      // the context it holds itself, which can be far smaller.
      const replayTokens = estimateReplayTokens(request.context);
      const handoffInput = extractHandoffInput(request.context);
      const incomingToolResults = handoffInput.results;
      const steeringText = handoffInput.steeringText;

      const parked = yield* request.pool.take(sessionKey);

      const prefixMatches =
        parked !== undefined &&
        parked.acknowledgedPrefixLength > 0 &&
        // `>=`: after an interrupted/failed turn agy acknowledged the request
        // itself, so pi retrying that same request adds nothing new.
        resolved.messages.length >= parked.acknowledgedPrefixLength &&
        historyHashOfPrefix(resolved.messages, parked.acknowledgedPrefixLength) ===
          parked.acknowledgedHistoryHash;

      const mode = decideEpisodeMode({
        hasParkedProcess: parked !== undefined,
        signatureMatches:
          parked !== undefined &&
          agyModelVendor(parked.currentAgyModelId) === agyModelVendor(agyModelId) &&
          parked.handle.spec.cwd === cwd &&
          parked.systemPrompt === resolved.systemPrompt,
        prefixMatches,
        pendingToolCallIds: parked?.pendingToolCallIds ?? [],
        // Images in a steering message cannot ride on an MCP result; respawn instead.
        incomingToolResultIds: handoffInput.steeringHasImages
          ? []
          : incomingToolResults.map((r) => r.toolCallId),
        handoffResultsWithinLimit: !exceedsHandoffResultLimit(
          incomingToolResults,
          MAX_HANDOFF_RESULT_BYTES - Buffer.byteLength(steeringText, "utf8"),
        ),
        modelChanged: parked !== undefined && parked.currentAgyModelId !== agyModelId,
      });

      let active: ParkedProcess;
      let pendingBlocks: ReturnType<typeof buildAcpPromptBlocks> | undefined;
      let preludePrompts: readonly ReturnType<typeof buildAcpPromptBlocks>[] = [];
      let existingPromptPromise: Promise<AcpPromptOutcome> | undefined;
      let toolUpdateDelta = "";
      const nextToolDigests = snapshotToolDigests(tools);
      const appDataDir = resolveAgyAppDataDir();

      // Replaying more than the model's window into a fresh agy cannot work:
      // fail with a context-overflow error so pi compacts and retries. pi's
      // own summary requests (no tools) are exempt so compaction can run.
      if (
        mode === "spawn" &&
        tools.length > 0 &&
        request.model.contextWindow > 0 &&
        replayTokens > request.model.contextWindow
      ) {
        if (parked) yield* request.pool.park(sessionKey, parked);

        return yield* Effect.fail(
          new AgyProcessError({
            message:
              `pi-agy-cli: this conversation is about ${replayTokens} tokens, but the ` +
              `maximum context length is ${request.model.contextWindow} tokens for ` +
              `${request.model.id}. Compact it before agy can take it over.`,
          }),
        );
      }

      if (mode === "spawn" || !parked) {
        if (parked) {
          yield* request.pool.retireInBackground(parked);
        }

        active = yield* request.pool.launch(
          {
            binary: request.settings.binary,
            model: request.model.id,
            agyModelId,
            cwd,
          },
          tools,
          resolved.systemPrompt,
        );
        const spawnPrompts = buildSpawnPrompts(request.context);
        preludePrompts = spawnPrompts.slice(0, -1);
        pendingBlocks = spawnPrompts[spawnPrompts.length - 1];
      } else if (mode === "handoff" && parked.activePrompt) {
        active = parked;
        toolUpdateDelta = diffToolSnapshots(parked.toolDigests, tools);
        active.handle.mcp.setTools(tools);
        existingPromptPromise = parked.activePrompt;
      } else {
        active = parked;
        toolUpdateDelta = diffToolSnapshots(parked.toolDigests, tools);
        active.handle.mcp.setTools(tools);
        pendingBlocks = buildAcpPromptBlocks(
          request.context,
          "turn",
          toolUpdateDelta || undefined,
          parked.acknowledgedPrefixLength,
        );
      }

      const bridge = request.bridge ?? createEventBridge(request.stream, request.model);

      let retiredActive = false;

      const retireActiveOnce = (): Effect.Effect<void> => {
        if (retiredActive) return Effect.void;
        retiredActive = true;

        return request.pool.retireInBackground(active);
      };

      let promptCancelled = false;

      const cancelPromptOnce = (): void => {
        if (promptCancelled) return;
        promptCancelled = true;
        active.handle.cancelPrompt();
      };

      /**
       * Reports the context size pi should budget for: the larger of what agy
       * holds now and pi's whole conversation (what a respawn must replay), so
       * pi compacts before its history outgrows the model's window even while
       * agy keeps a smaller context of its own. `session/prompt` usage sums every
       * model call of a prompt (which spans all of pi's tool round trips), so it
       * is used only when agy sent no `usage_update`.
       */
      const emitUsage = (outcome?: AcpPromptOutcome): void => {
        const context = active.handle.getContextUsage();

        if (context) {
          const contextTokens = Math.max(context.used, replayTokens);

          bridge.handleEvent({
            type: "usage",
            input: contextTokens,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: contextTokens,
          });
        } else if (outcome?.usage) {
          bridge.handleEvent({
            type: "usage",
            input: outcome.usage.inputTokens,
            output: outcome.usage.outputTokens,
            cacheRead: outcome.usage.cachedReadTokens,
            cacheWrite: outcome.usage.cachedWriteTokens,
            totalTokens: Math.max(outcome.usage.totalTokens, replayTokens),
          });
        }
      };

      let promptPromise: Promise<AcpPromptOutcome> | undefined = existingPromptPromise;
      /** Set when agy's session itself is unusable (e.g. invalid thinking signature). */
      let rebuildAfterFailure = false;

      /**
       * After the user interrupts, or a turn fails while agy is still running,
       * keep the warm session instead of respawning (modelled on @pots/pi-agy):
       * cancel the ACP turn, answer held tool calls with an error, and once agy
       * ends the turn, park it as having seen this whole request. The next
       * request then sends only what is new. Falls back to retiring when agy
       * never received the request, exited, or ignores the cancel.
       */
      const parkAfterInterruption = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (retiredActive) return;

          if (rebuildAfterFailure) {
            cancelPromptOnce();

            return yield* retireActiveOnce();
          }

          const prompt = promptPromise;
          const child = active.handle.child;

          const alive = (): boolean =>
            child.exitCode === null && child.signalCode === null && !child.killed;

          if (!prompt || !alive()) return yield* retireActiveOnce();

          cancelPromptOnce();

          const heldIds = new Set([
            ...active.handle.mcp.pendingToolCallIds(),
            ...active.handle.mcp.drainBufferedToolCalls().map((call) => call.id),
          ]);

          for (const id of heldIds) {
            active.handle.mcp.resolveToolCall(
              id,
              "Cancelled: the user interrupted this turn or it failed. Do not retry it unless asked.",
              true,
            );
          }

          const ended = yield* Effect.promise(() => settlesWithin(prompt, CANCEL_SETTLE_MS));

          if (!ended || !alive()) return yield* retireActiveOnce();

          yield* request.pool.park(sessionKey, {
            ...active,
            acknowledgedPrefixLength: resolved.messages.length,
            acknowledgedHistoryHash: computeHistoryHash(resolved.messages),
            pendingToolCallIds: [],
            activePrompt: undefined,
            toolDigests: nextToolDigests,
            lastStepIdx: readSessionCursors(appDataDir, active.handle.sessionId).lastStepIdx,
          });
        });

      const episodeOutcome = yield* Effect.gen(function* () {
        if (mode === "turn" && agyModelId !== active.currentAgyModelId) {
          yield* Effect.tryPromise({
            try: () => active.handle.setModel(agyModelId),
            catch: (err) =>
              err instanceof AgyProcessError
                ? err
                : new AgyProcessError({
                    message: err instanceof Error ? err.message : String(err),
                  }),
          }).pipe(Effect.tapError(() => retireActiveOnce()));
          const cursorsAfterSwitch = readSessionCursors(appDataDir, active.handle.sessionId);
          active = {
            ...active,
            currentAgyModelId: agyModelId,
            metaFloorIdx: cursorsAfterSwitch.nextMetaIdx,
          };
        }

        // Send any oversized instruction preludes before the live turn prompt.
        for (const prelude of preludePrompts) {
          if (request.options?.signal?.aborted) {
            yield* retireActiveOnce();

            return yield* Effect.interrupt;
          }

          const preludeCursors = readSessionCursors(appDataDir, active.handle.sessionId);
          yield* Effect.tryPromise({
            try: () => active.handle.startPrompt(prelude),
            catch: (err) =>
              err instanceof AgyProcessError
                ? err
                : new AgyProcessError({
                    message: err instanceof Error ? err.message : String(err),
                  }),
          }).pipe(Effect.tapError(() => retireActiveOnce()));

          const preludeTelemetry = readSessionTurnTelemetry(appDataDir, active.handle.sessionId, {
            metaFloorIdx: active.metaFloorIdx,
            lastStepIdx: preludeCursors.lastStepIdx,
            checkHiddenErrors: true,
          });

          if (preludeTelemetry?.hiddenError) {
            yield* retireActiveOnce();

            return yield* Effect.fail(
              new AgyProcessError({ message: preludeTelemetry.hiddenError.message }),
            );
          }
        }

        const turnCursors =
          mode === "handoff"
            ? { nextMetaIdx: active.metaFloorIdx, lastStepIdx: active.lastStepIdx }
            : readSessionCursors(appDataDir, active.handle.sessionId);

        const result = yield* Effect.callback<
          | { readonly kind: "completed"; readonly lastStepIdx: number }
          | {
              readonly kind: "handoff";
              readonly toolIds: readonly string[];
              readonly lastStepIdx: number;
            },
          AgyProcessError | AgyAbortedError | AgyTimeoutError
        >((resume, fiberSignal) => {
          let settled = false;
          const heldCalls: HeldToolCall[] = [];
          let batchTimer: ReturnType<typeof setTimeout> | undefined;

          const cleanupListeners = (): void => {
            if (batchTimer) {
              clearTimeout(batchTimer);
              batchTimer = undefined;
            }

            active.handle.setUpdateListener(undefined);
            active.handle.setExitListener(undefined);
            active.handle.mcp.setOnToolCall(undefined);

            if (abortHandler && request.options?.signal) {
              request.options.signal.removeEventListener("abort", abortHandler);
            }
          };

          const finish = (
            effect: Effect.Effect<
              | { readonly kind: "completed"; readonly lastStepIdx: number }
              | {
                  readonly kind: "handoff";
                  readonly toolIds: readonly string[];
                  readonly lastStepIdx: number;
                },
              AgyProcessError | AgyAbortedError | AgyTimeoutError
            >,
          ): void => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            resume(effect);
          };

          const flushToolCalls = (): void => {
            if (settled || heldCalls.length === 0) return;
            settled = true;
            cleanupListeners();

            for (const call of heldCalls) {
              bridge.handleEvent({
                type: "tool_call",
                id: call.id,
                name: call.name,
                arguments: call.arguments,
              });
            }

            emitUsage();
            bridge.handleEvent({ type: "done", stopReason: "toolUse" });
            resume(
              Effect.succeed({
                kind: "handoff",
                toolIds: heldCalls.map((c) => c.id),
                lastStepIdx: turnCursors.lastStepIdx,
              }),
            );
          };

          const abortHandler = (): void => {
            if (settled) return;
            emitUsage();
            cancelPromptOnce();
            finish(Effect.interrupt);
          };

          if (fiberSignal.aborted || request.options?.signal?.aborted) {
            abortHandler();

            return;
          }

          if (request.options?.signal) {
            request.options.signal.addEventListener("abort", abortHandler, { once: true });
          }

          active.handle.setExitListener((err) => {
            if (settled) return;
            emitUsage();
            finish(Effect.fail(err));
          });

          active.handle.setUpdateListener((update) => {
            if (settled) return;
            const kind = update.sessionUpdate;

            if (kind === "agent_message_chunk") {
              const text = extractChunkText(update);

              if (text) bridge.handleEvent({ type: "text_delta", text });
            } else if (kind === "agent_thought_chunk") {
              const thinking = extractChunkText(update);

              if (thinking) bridge.handleEvent({ type: "thinking_delta", thinking });
            } else if (kind === "usage_update") {
              emitUsage();
            }
          });

          active.handle.mcp.setOnToolCall((call) => {
            if (settled) return;
            heldCalls.push(call);

            if (batchTimer) clearTimeout(batchTimer);
            batchTimer = setTimeout(flushToolCalls, TOOL_BATCH_WINDOW_MS);
          });

          // Listeners are now attached — start prompt or resolve held tool calls!
          if (mode === "handoff") {
            const lastSuffix =
              [toolUpdateDelta, steeringText].filter((part) => part).join("\n\n") || undefined;

            incomingToolResults.forEach((result, idx) => {
              const isLast = idx === incomingToolResults.length - 1;
              active.handle.mcp.resolveToolCall(
                result.toolCallId,
                result.content,
                result.isError,
                isLast ? lastSuffix : undefined,
              );
            });
          } else if (pendingBlocks) {
            promptPromise = active.handle.startPrompt(pendingBlocks);
          }

          const activePromise = promptPromise;

          if (!activePromise) {
            finish(Effect.fail(new AgyProcessError({ message: "Missing in-flight ACP prompt" })));

            return;
          }

          void activePromise
            .then((outcome) => {
              if (settled) return;

              const buffered = active.handle.mcp.drainBufferedToolCalls();

              for (const call of buffered) {
                heldCalls.push(call);
              }

              if (heldCalls.length > 0) {
                flushToolCalls();

                return;
              }

              if (active.handle.mcp.hasPendingToolCalls()) {
                // agy ended its turn while still holding tool calls: its session
                // no longer matches pi's history, so rebuild instead of parking.
                rebuildAfterFailure = true;
                emitUsage();
                finish(
                  Effect.fail(
                    new AgyProcessError({
                      message: "ACP prompt ended with unresolved pending MCP tool calls",
                      stderr: active.handle.getStderr(),
                    }),
                  ),
                );

                return;
              }

              const telemetry = readSessionTurnTelemetry(appDataDir, active.handle.sessionId, {
                metaFloorIdx: active.metaFloorIdx,
                lastStepIdx: turnCursors.lastStepIdx,
                checkHiddenErrors: true,
              });

              if (telemetry?.hiddenError) {
                rebuildAfterFailure = telemetry.hiddenError.kind === "invalid_thinking_signature";
                emitUsage();
                finish(
                  Effect.fail(
                    new AgyProcessError({
                      message: telemetry.hiddenError.message,
                      stderr: active.handle.getStderr(),
                    }),
                  ),
                );

                return;
              }

              emitUsage(outcome);
              bridge.handleEvent({ type: "done", stopReason: outcome.stopReason });
              finish(Effect.succeed({ kind: "completed", lastStepIdx: turnCursors.lastStepIdx }));
            })
            .catch((cause: unknown) => {
              if (settled) return;
              emitUsage();

              const procErr =
                cause instanceof AgyProcessError
                  ? cause
                  : new AgyProcessError({
                      message: cause instanceof Error ? cause.message : String(cause),
                      stderr: active.handle.getStderr(),
                    });

              finish(Effect.fail(procErr));
            });

          return Effect.sync(() => {
            if (!settled) {
              settled = true;
              cleanupListeners();
              emitUsage();
              cancelPromptOnce();
            }
          });
        }).pipe(Effect.tapError(() => parkAfterInterruption()));

        return result;
      }).pipe(Effect.onInterrupt(() => parkAfterInterruption()));

      const latestCursors = readSessionCursors(appDataDir, active.handle.sessionId);
      const nextPrefixLength = resolved.messages.length + 1;
      const nextHistoryHash = computeHistoryHash([...resolved.messages, bridge.getOutput()]);

      if (episodeOutcome.kind === "handoff") {
        yield* request.pool.park(sessionKey, {
          ...active,
          acknowledgedPrefixLength: nextPrefixLength,
          acknowledgedHistoryHash: nextHistoryHash,
          pendingToolCallIds: episodeOutcome.toolIds,
          activePrompt: promptPromise,
          toolDigests: nextToolDigests,
          lastStepIdx: episodeOutcome.lastStepIdx,
        });
      } else {
        yield* request.pool.park(sessionKey, {
          ...active,
          acknowledgedPrefixLength: nextPrefixLength,
          acknowledgedHistoryHash: nextHistoryHash,
          pendingToolCallIds: [],
          activePrompt: undefined,
          toolDigests: nextToolDigests,
          lastStepIdx: latestCursors.lastStepIdx,
        });
      }

      yield* recordSpan({
        name: "episode",
        durationMs: Date.now() - startMs,
        attributes: {
          mode,
          model: request.model.id,
          agyModel: active.currentAgyModelId,
          outcome: episodeOutcome.kind,
        },
      });
    }),
  );
}
