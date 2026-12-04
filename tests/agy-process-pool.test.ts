import { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { makeProcessPool, type ParkedProcess, type ProcessPool } from "../src/agy-process-pool.ts";
import type { AcpPromptOutcome, AgyProcessHandle } from "../src/agy-process.ts";
import type { LoopbackMcpServer } from "../src/mcp-inband.ts";
import { traceFileForDate } from "../src/trace-location.ts";

interface FakeParkedOptions {
  readonly pendingToolCallIds?: readonly string[];
  readonly activePrompt?: Promise<AcpPromptOutcome>;
  /** Extra finalizer registered on the parked scope (spy, defect, or delay). */
  readonly finalizer?: Effect.Effect<void>;
}

interface FakeParkedProcess {
  readonly parked: ParkedProcess;
  /** Completes once every finalizer registered on `parked.scope` has run. */
  readonly closed: Deferred.Deferred<void>;
}

const openScopes: Scope.Closeable[] = [];
let workDir = "";
let prevStateHome: string | undefined;

function makeStubMcp(): LoopbackMcpServer {
  const url = "http://127.0.0.1:1/mcp/test";

  return {
    url,
    mcpServerConfig: { type: "http", name: "pi-tools", url, headers: [] },
    setTools: () => {},
    getAdvertisedToolNames: () => new Set<string>(),
    setOnToolCall: () => {},
    resolveToolCall: () => false,
    hasPendingToolCalls: () => false,
    pendingToolCallIds: () => [],
    hasBufferedToolCalls: () => false,
    drainBufferedToolCalls: () => [],
    unref: () => {},
    ref: () => {},
    close: () => Promise.resolve(),
  };
}

function makeStubHandle(): AgyProcessHandle {
  return {
    id: "agy-fake",
    spec: {
      binary: "agy-fake",
      model: "gemini-4-neon",
      agyModelId: "gemini-4-neon-high",
      cwd: "/",
    },
    sessionId: "fake-session",
    // An unspawned ChildProcess has no pid, so kill/ref/unref are inert.
    child: new ChildProcess(),
    mcp: makeStubMcp(),
    startPrompt: () => Promise.resolve({ stopReason: "stop" }),
    setModel: () => Promise.resolve(),
    getContextUsage: () => undefined,
    cancelPrompt: () => {},
    setUpdateListener: () => {},
    setExitListener: () => {},
    getStderr: () => "",
    close: Effect.void,
  };
}

function makeFakeParkedProcess(options: FakeParkedOptions = {}): Effect.Effect<FakeParkedProcess> {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    openScopes.push(scope);
    const closed = yield* Deferred.make<void>();

    // Finalizers run in reverse order, so the completion signal registered first runs last.
    yield* Scope.addFinalizer(scope, Deferred.succeed(closed, undefined));

    if (options.finalizer) yield* Scope.addFinalizer(scope, options.finalizer);

    const parked: ParkedProcess = {
      handle: makeStubHandle(),
      scope,
      acknowledgedPrefixLength: 1,
      acknowledgedHistoryHash: "hash",
      pendingToolCallIds: options.pendingToolCallIds ?? [],
      activePrompt: options.activePrompt,
      currentAgyModelId: "gemini-4-neon-high",
      systemPrompt: "",
      toolDigests: new Map(),
      metaFloorIdx: 0,
      lastStepIdx: -1,
    };

    return { parked, closed };
  });
}

async function makeScopedPool(cap: number): Promise<ProcessPool> {
  const scope = await Effect.runPromise(Scope.make());
  openScopes.push(scope);

  return Effect.runPromise(makeProcessPool(cap).pipe(Scope.provide(scope)));
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-pool-"));
  prevStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(workDir, "state");
});

afterEach(async () => {
  for (const scope of openScopes.splice(0).reverse()) {
    await Effect.runPromiseExit(Scope.close(scope, Exit.void));
  }

  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = prevStateHome;
  rmSync(workDir, { recursive: true, force: true });
});

describe("agy-process-pool", () => {
  it("serializes same-session leases and hands the parked process to the next lease", async () => {
    const events: string[] = [];

    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const pool = yield* makeProcessPool(2);
          const fake = yield* makeFakeParkedProcess();
          const parkedSignal = yield* Deferred.make<void>();

          const first = pool.withSessionLease(
            "sess-same",
            Effect.gen(function* () {
              events.push("f1:start");
              yield* pool.park("sess-same", fake.parked);
              events.push("f1:park");
              yield* Deferred.succeed(parkedSignal, undefined);
              yield* Effect.sleep("20 millis");
              events.push("f1:end");
            }),
          );

          const second = pool.withSessionLease(
            "sess-same",
            Effect.sync(() => events.push("f2:start")).pipe(Effect.andThen(pool.take("sess-same"))),
          );

          const fiber1 = yield* Effect.forkChild(first);
          // Fork the second lease only while the first one is still holding it.
          yield* Deferred.await(parkedSignal);
          const fiber2 = yield* Effect.forkChild(second);
          yield* Fiber.join(fiber1);
          const taken = yield* Fiber.join(fiber2);

          return { taken, expected: fake.parked };
        }),
      ),
    );

    expect(events).toEqual(["f1:start", "f1:park", "f1:end", "f2:start"]);
    expect(observed.taken).toBe(observed.expected);
  });

  it("interrupts an aborted waiting lease without wedging the session lease", async () => {
    const pool = await makeScopedPool(2);
    const events: string[] = [];
    const holderEntered = Deferred.makeUnsafe<void>();
    const releaseHolder = Deferred.makeUnsafe<void>();

    const holder = Effect.runPromise(
      pool.withSessionLease(
        "sess-same",
        Effect.gen(function* () {
          events.push("f1:start");
          yield* Deferred.succeed(holderEntered, undefined);
          yield* Deferred.await(releaseHolder);
          events.push("f1:end");
        }),
      ),
    );

    await Effect.runPromise(Deferred.await(holderEntered));
    const controller = new AbortController();

    const waiting = Effect.runPromiseExit(
      pool.withSessionLease(
        "sess-same",
        Effect.sync(() => events.push("f2:start")),
      ),
      { signal: controller.signal },
    );

    await sleep(10);
    controller.abort();
    const waitingExit = await waiting;

    const interruptedOnly =
      Exit.isFailure(waitingExit) && Cause.hasInterruptsOnly(waitingExit.cause);

    expect(interruptedOnly).toBe(true);

    await Effect.runPromise(Deferred.succeed(releaseHolder, undefined));
    await holder;

    const third = await Effect.runPromise(
      pool.withSessionLease("sess-same", Effect.succeed("third")).pipe(Effect.timeout("1 second")),
    );

    expect(third).toBe("third");
    expect(events).toEqual(["f1:start", "f1:end"]);
  });

  it("evicts only idle sessions when over capacity", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const pool = yield* makeProcessPool(2);
          const a = yield* makeFakeParkedProcess({ pendingToolCallIds: ["tc-1"] });
          const b = yield* makeFakeParkedProcess();
          const c = yield* makeFakeParkedProcess();

          yield* pool.park("A", a.parked);
          yield* pool.park("B", b.parked);
          yield* pool.park("C", c.parked);
          yield* Deferred.await(b.closed).pipe(Effect.timeout("1 second"));

          return {
            aClosed: yield* Deferred.isDone(a.closed),
            cClosed: yield* Deferred.isDone(c.closed),
            takenA: yield* pool.take("A"),
            takenB: yield* pool.take("B"),
            takenC: yield* pool.take("C"),
            expectedA: a.parked,
            expectedC: c.parked,
          };
        }),
      ),
    );

    expect(result.aClosed).toBe(false);
    expect(result.cClosed).toBe(false);
    expect(result.takenA).toBe(result.expectedA);
    expect(result.takenB).toBeUndefined();
    expect(result.takenC).toBe(result.expectedC);
  });

  it("supervises failing background retirement without unhandled rejections", async () => {
    const pool = await makeScopedPool(2);
    let unhandledCount = 0;

    const onUnhandled = (): void => {
      unhandledCount++;
    };

    process.on("unhandledRejection", onUnhandled);

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fake = yield* makeFakeParkedProcess({
            finalizer: Effect.die(new Error("finalizer-boom")),
          });

          yield* pool.retireInBackground(fake.parked);
          yield* pool.shutdown();
        }),
      );
      await sleep(20);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandledCount).toBe(0);

    const trace = readFileSync(traceFileForDate(), "utf8");

    expect(trace).toContain('"name":"pool.retire_error"');
    expect(trace).toContain('"hasDies":true');
  });

  it("awaits in-flight background retirement on shutdown", async () => {
    const pool = await makeScopedPool(2);
    let finished = false;

    const elapsedMs = await Effect.runPromise(
      Effect.gen(function* () {
        const fake = yield* makeFakeParkedProcess({
          finalizer: Effect.sleep("50 millis").pipe(
            Effect.andThen(
              Effect.sync(() => {
                finished = true;
              }),
            ),
          ),
        });

        const startMs = Date.now();
        yield* pool.retireInBackground(fake.parked);
        yield* pool.shutdown();

        return Date.now() - startMs;
      }),
    );

    expect(finished).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(45);
  });

  it("registers a single process exit listener across pools", async () => {
    const before = process.listenerCount("exit");
    const scopes: Scope.Closeable[] = [];

    for (let i = 0; i < 5; i++) {
      const scope = await Effect.runPromise(Scope.make());
      openScopes.push(scope);
      scopes.push(scope);
      await Effect.runPromise(makeProcessPool(2).pipe(Scope.provide(scope)));
    }

    const whileOpen = process.listenerCount("exit");

    for (const scope of scopes) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }

    expect(whileOpen - before).toBeLessThanOrEqual(1);
    expect(process.listenerCount("exit") - before).toBeLessThanOrEqual(1);
  });
});
