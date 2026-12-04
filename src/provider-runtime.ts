/**
 * Effect runtime boundary for pi-agy-cli.
 * Guarantees one fiber per call and a single terminal event on pi's stream.
 */

import type {
  Api,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { Cause, Effect, Exit, Layer, ManagedRuntime, Match, Option } from "effect";
import { ProcessPoolLive, ProcessPoolService } from "./agy-process-pool.ts";
import { runEpisode, type EpisodeRequest } from "./episode.ts";
import type { AgyAbortedError, AgyProcessError, AgyTimeoutError } from "./errors.ts";
import { createEventBridge } from "./event-bridge.ts";
import type { PiInputContext } from "./pi-context.ts";
import type { ProviderSettings } from "./provider-env.ts";
import { endStreamWithError } from "./terminal-event.ts";
import { recordSpan } from "./tracing.ts";

export type EpisodeRunner = (
  request: EpisodeRequest,
) => Effect.Effect<void, AgyProcessError | AgyAbortedError | AgyTimeoutError>;

export interface ProviderRuntimeDependencies {
  readonly poolLayer?: Layer.Layer<ProcessPoolService>;
  readonly executeEpisode?: EpisodeRunner;
}

export interface ProviderRuntime {
  readonly startEpisode: (
    stream: AssistantMessageEventStream,
    model: Model<Api>,
    context: PiInputContext,
    options?: SimpleStreamOptions,
  ) => void;
  readonly retireSession: (sessionKey: string) => Promise<void>;
  readonly shutdown: () => Promise<void>;
}

function recordExitSpan(
  modelId: string,
  durationMs: number,
  outcome: string,
  errorTag: string,
): void {
  Effect.runSync(
    recordSpan({
      name: "episode.exit",
      durationMs,
      attributes: {
        model: modelId,
        outcome,
        errorTag,
      },
    }),
  );
}

export function createProviderRuntime(
  settings: ProviderSettings,
  deps?: ProviderRuntimeDependencies,
): ProviderRuntime {
  const runtime = ManagedRuntime.make(deps?.poolLayer ?? ProcessPoolLive(settings.poolCap));
  const executeEpisode = deps?.executeEpisode ?? runEpisode;

  const startEpisode: ProviderRuntime["startEpisode"] = (stream, model, context, options) => {
    const startMs = Date.now();
    const bridge = createEventBridge(stream, model);

    const program = Effect.gen(function* () {
      if (options?.signal?.aborted) {
        return yield* Effect.interrupt;
      }

      const pool = yield* ProcessPoolService;

      return yield* executeEpisode({
        stream,
        model,
        bridge,
        context,
        options,
        settings,
        pool,
      });
    });

    void runtime
      .runPromiseExit(program, { signal: options?.signal })
      .then((exit) => {
        if (Exit.isSuccess(exit)) return;

        const durationMs = Date.now() - startMs;

        if (Cause.hasInterruptsOnly(exit.cause)) {
          if (endStreamWithError(stream, bridge.getOutput(), "aborted", "Request aborted")) {
            recordExitSpan(model.id, durationMs, "aborted", "Interrupt");
          }

          return;
        }

        const typedError = Cause.findErrorOption(exit.cause);

        if (Option.isSome(typedError)) {
          const mapped = Match.value(typedError.value).pipe(
            Match.tagsExhaustive({
              AgyAbortedError: (e) => ({
                stopReason: "aborted" as const,
                outcome: "aborted",
                errorTag: "AgyAbortedError",
                message: e.reason,
              }),
              AgyProcessError: (e) => ({
                stopReason: "error" as const,
                outcome: "error",
                errorTag: "AgyProcessError",
                message: e.message,
              }),
              AgyTimeoutError: (e) => ({
                stopReason: "error" as const,
                outcome: "timeout",
                errorTag: "AgyTimeoutError",
                message: `Antigravity request timed out after ${e.timeoutMs} ms`,
              }),
            }),
          );

          if (endStreamWithError(stream, bridge.getOutput(), mapped.stopReason, mapped.message)) {
            recordExitSpan(model.id, durationMs, mapped.outcome, mapped.errorTag);
          }

          return;
        }

        const squashed = Cause.squash(exit.cause);
        const message = squashed instanceof Error ? squashed.message : String(squashed);

        if (endStreamWithError(stream, bridge.getOutput(), "error", message)) {
          recordExitSpan(model.id, durationMs, "defect", "Defect");
        }
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause);

        if (endStreamWithError(stream, bridge.getOutput(), "error", message)) {
          recordExitSpan(model.id, Date.now() - startMs, "defect", "PromiseRejection");
        }
      });
  };

  const retireSession = (sessionKey: string): Promise<void> =>
    runtime
      .runPromiseExit(Effect.flatMap(ProcessPoolService, (pool) => pool.retireSession(sessionKey)))
      .then(
        () => undefined,
        () => undefined,
      );

  const shutdown = (): Promise<void> => runtime.dispose();

  return { startEpisode, retireSession, shutdown };
}
