/**
 * Warm process pool for `agy acp` subprocesses: leases, parking, cap, and
 * non-blocking background retirement.
 */

import type { Tool } from "@earendil-works/pi-ai";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Scope,
  Semaphore,
  SynchronizedRef,
} from "effect";
import type { AgyLaunchSpec } from "./agy-cli.ts";
import {
  killProcessGroup,
  spawnAgyProcess,
  type AcpPromptOutcome,
  type AgyProcessHandle,
} from "./agy-process.ts";
import type { AgyProcessError } from "./errors.ts";
import { snapshotToolDigests } from "./tool-mapping.ts";
import { recordSpan } from "./tracing.ts";

export interface ParkedProcess {
  readonly handle: AgyProcessHandle;
  readonly scope: Scope.Closeable;
  readonly acknowledgedPrefixLength: number;
  readonly acknowledgedHistoryHash: string;
  readonly pendingToolCallIds: readonly string[];
  readonly activePrompt?: Promise<AcpPromptOutcome>;
  /** agy model id (effort variant) the session currently runs. */
  readonly currentAgyModelId: string;
  /**
   * pi system prompt imported at spawn. agy only receives it on spawn, so a
   * changed prompt (e.g. an extension's before_agent_start addition) must
   * retire the process instead of continuing with stale instructions.
   */
  readonly systemPrompt: string;
  /** Digests of active Pi tools last advertised to this session. */
  readonly toolDigests: ReadonlyMap<string, string>;
  /** Floor index in `gen_metadata` for the current model (advances on model switch). */
  readonly metaFloorIdx: number;
  /** Last inspected `steps.idx` in the session SQLite DB. */
  readonly lastStepIdx: number;
}

export interface ProcessPool {
  readonly take: (sessionKey: string) => Effect.Effect<ParkedProcess | undefined>;
  readonly launch: (
    spec: AgyLaunchSpec,
    tools?: readonly Tool[],
    systemPrompt?: string,
  ) => Effect.Effect<ParkedProcess, AgyProcessError>;
  readonly park: (sessionKey: string, parked: ParkedProcess) => Effect.Effect<void>;
  readonly retireInBackground: (parked: ParkedProcess) => Effect.Effect<void>;
  readonly withSessionLease: <A, E, R>(
    sessionKey: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly retireSession: (sessionKey: string) => Effect.Effect<void>;
  readonly shutdown: () => Effect.Effect<void>;
}

interface Refable {
  unref?: () => void;
  ref?: () => void;
}

function toRefable(
  handle: AgyProcessHandle["child"]["stdin"] | AgyProcessHandle["child"]["stdout"],
): Refable | null {
  if (!handle) return null;

  // SAFETY: Default piped Node stdio streams expose net.Socket/Pipe ref/unref methods at runtime.
  return handle as Refable;
}

function setProcessRef(parked: ParkedProcess, keepAlive: boolean): void {
  const { child, mcp } = parked.handle;

  const targets: readonly (Refable | null)[] = [
    child,
    toRefable(child.stdin),
    toRefable(child.stdout),
    toRefable(child.stderr),
  ];

  for (const target of targets) {
    if (keepAlive) target?.ref?.();
    else target?.unref?.();
  }

  if (keepAlive) mcp.ref();
  else mcp.unref();
}

interface SessionSemaphoreEntry {
  readonly semaphore: Semaphore.Semaphore;
  waiters: number;
}

interface PoolState {
  readonly parkedBySession: Map<string, ParkedProcess>;
  readonly sessionSemaphores: Map<string, SessionSemaphoreEntry>;
  readonly retireEpochs: Map<string, number>;
  readonly activeLeaseEpochs: Map<string, number>;
  readonly closed: boolean;
}

interface ParkPlan {
  readonly nextState: PoolState;
  readonly toRetire: readonly ParkedProcess[];
}

const activePoolCleanups = new Set<() => void>();
let exitListenerRegistered = false;

function runAllPoolCleanups(): void {
  for (const cleanup of activePoolCleanups) {
    try {
      cleanup();
    } catch {
      // Exit-time cleanup is best effort; keep killing remaining pools.
    }
  }

  activePoolCleanups.clear();
}

function registerPoolExitCleanup(cleanup: () => void): () => void {
  if (!exitListenerRegistered) {
    exitListenerRegistered = true;
    process.once("exit", runAllPoolCleanups);
  }

  activePoolCleanups.add(cleanup);

  return () => {
    activePoolCleanups.delete(cleanup);
  };
}

function isEvictable(candidateKey: string, candidate: ParkedProcess, sessionKey: string): boolean {
  return (
    candidateKey !== sessionKey &&
    candidate.pendingToolCallIds.length === 0 &&
    candidate.activePrompt === undefined
  );
}

function planPark(
  state: PoolState,
  sessionKey: string,
  parked: ParkedProcess,
  cap: number,
): ParkPlan {
  const activeEpoch = state.activeLeaseEpochs.get(sessionKey);
  const currentEpoch = state.retireEpochs.get(sessionKey) ?? 0;

  if (state.closed || (activeEpoch !== undefined && activeEpoch !== currentEpoch)) {
    return { nextState: state, toRetire: [parked] };
  }

  const toRetire: ParkedProcess[] = [];
  const nextParked = new Map(state.parkedBySession);
  const displaced = nextParked.get(sessionKey);

  if (displaced) {
    toRetire.push(displaced);
    nextParked.delete(sessionKey);
  }

  nextParked.set(sessionKey, parked);
  setProcessRef(parked, false);

  while (nextParked.size > cap) {
    let victimKey: string | undefined;
    let victim: ParkedProcess | undefined;

    for (const [candidateKey, candidate] of nextParked.entries()) {
      if (isEvictable(candidateKey, candidate, sessionKey)) {
        victimKey = candidateKey;
        victim = candidate;

        break;
      }
    }

    if (victimKey === undefined || victim === undefined) break;
    nextParked.delete(victimKey);
    toRetire.push(victim);
  }

  return { nextState: { ...state, parkedBySession: nextParked }, toRetire };
}

export function makeProcessPool(cap: number): Effect.Effect<ProcessPool, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Allocated first so its finalizer runs after the pool shutdown finalizer.
    const retireFibers = yield* FiberSet.make<void, never>();

    const stateRef = yield* SynchronizedRef.make<PoolState>({
      parkedBySession: new Map(),
      sessionSemaphores: new Map(),
      retireEpochs: new Map(),
      activeLeaseEpochs: new Map(),
      closed: false,
    });

    const killAllSync = (): void => {
      const { parkedBySession } = SynchronizedRef.getUnsafe(stateRef);

      for (const parked of parkedBySession.values()) {
        killProcessGroup(parked.handle.child);
        void parked.handle.mcp.close();
      }

      parkedBySession.clear();
    };

    const unregisterExit = registerPoolExitCleanup(killAllSync);

    const closeScopeSafely = (parked: ParkedProcess): Effect.Effect<void> =>
      Scope.close(parked.scope, Exit.void).pipe(
        Effect.catchCause((cause) =>
          recordSpan({
            name: "pool.retire_error",
            durationMs: 0,
            attributes: {
              hasDies: Cause.hasDies(cause),
              hasFails: Cause.hasFails(cause),
              hasInterrupts: Cause.hasInterrupts(cause),
            },
          }),
        ),
      );

    const retireInBackground = (parked: ParkedProcess): Effect.Effect<void> =>
      FiberSet.run(retireFibers, closeScopeSafely(parked)).pipe(Effect.asVoid);

    const acquireSessionSemaphore = (sessionKey: string): Effect.Effect<Semaphore.Semaphore> =>
      SynchronizedRef.modify(stateRef, (state): readonly [Semaphore.Semaphore, PoolState] => {
        const sessionSemaphores = new Map(state.sessionSemaphores);
        const existing = sessionSemaphores.get(sessionKey);

        const entry: SessionSemaphoreEntry = existing
          ? { semaphore: existing.semaphore, waiters: existing.waiters + 1 }
          : { semaphore: Semaphore.makeUnsafe(1), waiters: 1 };

        sessionSemaphores.set(sessionKey, entry);

        return [entry.semaphore, { ...state, sessionSemaphores }];
      });

    const releaseSessionSemaphore = (sessionKey: string): Effect.Effect<void> =>
      SynchronizedRef.update(stateRef, (state) => {
        const existing = state.sessionSemaphores.get(sessionKey);

        if (!existing) return state;
        const sessionSemaphores = new Map(state.sessionSemaphores);
        const waiters = existing.waiters - 1;

        if (waiters <= 0) sessionSemaphores.delete(sessionKey);
        else sessionSemaphores.set(sessionKey, { semaphore: existing.semaphore, waiters });

        return { ...state, sessionSemaphores };
      });

    const markLeaseActive = (sessionKey: string): Effect.Effect<void> =>
      SynchronizedRef.update(stateRef, (state) => {
        const activeLeaseEpochs = new Map(state.activeLeaseEpochs);
        activeLeaseEpochs.set(sessionKey, state.retireEpochs.get(sessionKey) ?? 0);

        return { ...state, activeLeaseEpochs };
      });

    const clearLeaseActive = (sessionKey: string): Effect.Effect<void> =>
      SynchronizedRef.update(stateRef, (state) => {
        if (!state.activeLeaseEpochs.has(sessionKey)) return state;
        const activeLeaseEpochs = new Map(state.activeLeaseEpochs);
        activeLeaseEpochs.delete(sessionKey);

        return { ...state, activeLeaseEpochs };
      });

    const withSessionLease = <A, E, R>(
      sessionKey: string,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        acquireSessionSemaphore(sessionKey),
        (semaphore) =>
          Semaphore.withPermit(semaphore)(
            markLeaseActive(sessionKey).pipe(
              Effect.andThen(effect),
              Effect.ensuring(clearLeaseActive(sessionKey)),
            ),
          ),
        () => releaseSessionSemaphore(sessionKey),
      );

    const take = (sessionKey: string): Effect.Effect<ParkedProcess | undefined> =>
      SynchronizedRef.modify(stateRef, (state): readonly [ParkedProcess | undefined, PoolState] => {
        const existing = state.parkedBySession.get(sessionKey);

        if (!existing) return [undefined, state];
        const parkedBySession = new Map(state.parkedBySession);
        parkedBySession.delete(sessionKey);
        setProcessRef(existing, true);

        return [existing, { ...state, parkedBySession }];
      });

    const launch = (
      spec: AgyLaunchSpec,
      tools: readonly Tool[] = [],
      systemPrompt = "",
    ): Effect.Effect<ParkedProcess, AgyProcessError> =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const handle = yield* spawnAgyProcess(spec, tools).pipe(Scope.provide(scope));

        return {
          handle,
          scope,
          acknowledgedPrefixLength: 0,
          acknowledgedHistoryHash: "",
          pendingToolCallIds: [],
          currentAgyModelId: spec.agyModelId,
          systemPrompt,
          toolDigests: snapshotToolDigests(tools),
          metaFloorIdx: 0,
          lastStepIdx: -1,
        };
      });

    const park = (sessionKey: string, parked: ParkedProcess): Effect.Effect<void> =>
      Effect.gen(function* () {
        const toRetire = yield* SynchronizedRef.modify(
          stateRef,
          (state): readonly [readonly ParkedProcess[], PoolState] => {
            const plan = planPark(state, sessionKey, parked, cap);

            return [plan.toRetire, plan.nextState];
          },
        );

        for (const victim of toRetire) {
          yield* retireInBackground(victim);
        }
      });

    const retireSession = (sessionKey: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const removed = yield* SynchronizedRef.modify(
          stateRef,
          (state): readonly [ParkedProcess | undefined, PoolState] => {
            const retireEpochs = new Map(state.retireEpochs);
            retireEpochs.set(sessionKey, (state.retireEpochs.get(sessionKey) ?? 0) + 1);
            const existing = state.parkedBySession.get(sessionKey);

            if (!existing) return [undefined, { ...state, retireEpochs }];
            const parkedBySession = new Map(state.parkedBySession);
            parkedBySession.delete(sessionKey);

            return [existing, { ...state, retireEpochs, parkedBySession }];
          },
        );

        if (removed) {
          const fiber = yield* FiberSet.run(retireFibers, closeScopeSafely(removed));
          yield* Fiber.await(fiber);
        }
      });

    const shutdown = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const drained = yield* SynchronizedRef.modify(
          stateRef,
          (state): readonly [readonly ParkedProcess[], PoolState] => [
            [...state.parkedBySession.values()],
            { ...state, parkedBySession: new Map(), closed: true },
          ],
        );

        for (const entry of drained) {
          yield* retireInBackground(entry);
        }

        yield* FiberSet.awaitEmpty(retireFibers);
        unregisterExit();
      });

    yield* Effect.addFinalizer(() => shutdown());

    return {
      take,
      launch,
      park,
      retireInBackground,
      withSessionLease,
      retireSession,
      shutdown,
    };
  });
}

export class ProcessPoolService extends Context.Service<ProcessPoolService, ProcessPool>()(
  "pi-agy-cli/ProcessPool",
) {}

export const ProcessPoolLive = (cap: number): Layer.Layer<ProcessPoolService> =>
  Layer.effect(ProcessPoolService, makeProcessPool(cap));
