import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { AgyAbortedError, AgyProcessError, AgyTimeoutError } from "../src/errors.ts";
import type { PiInputContext } from "../src/pi-context.ts";
import { resolveProviderSettings } from "../src/provider-env.ts";
import {
  createProviderRuntime,
  type EpisodeRunner,
  type ProviderRuntime,
} from "../src/provider-runtime.ts";
import { traceFileForDate } from "../src/trace-location.ts";

const STUB_BIN = resolve("tests/e2e/agy-stub.cjs");

const TEST_MODEL: Model<Api> = {
  id: "gemini-4-neon-high",
  name: "Gemini 4 Neon (High)",
  api: "pi-agy-cli",
  provider: "pi-agy-cli",
  baseUrl: "pi-agy-cli",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

type ErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

const ENV_KEYS = ["XDG_STATE_HOME", "AGY_STUB_CANCEL_FILE", "AGY_STUB_PID_FILE"] as const;

let workDir = "";
let unhandledRejections = 0;
let savedEnv = new Map<string, string | undefined>();
let runtimes: ProviderRuntime[] = [];

const onUnhandledRejection = (): void => {
  unhandledRejections += 1;
};

function userContext(text: string): PiInputContext {
  return { messages: [{ role: "user", content: text, timestamp: 1 }] };
}

function trackRuntime(runtime: ProviderRuntime): ProviderRuntime {
  runtimes.push(runtime);

  return runtime;
}

async function collectStream(
  stream: AssistantMessageEventStream,
): Promise<readonly AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];

  for await (const event of stream) {
    events.push(event);
  }

  return events;
}

function terminalEventsOf(events: readonly AssistantMessageEvent[]): AssistantMessageEvent[] {
  return events.filter((event) => event.type === "done" || event.type === "error");
}

function expectSingleError(events: readonly AssistantMessageEvent[]): ErrorEvent {
  const terminals = terminalEventsOf(events);

  expect(terminals).toHaveLength(1);
  expect(events[events.length - 1]).toBe(terminals[0]);

  const [terminal] = terminals;

  if (terminal?.type !== "error") {
    throw new Error(`expected an error terminal event, got ${terminal?.type ?? "none"}`);
  }

  return terminal;
}

function runWithSeam(
  executeEpisode: EpisodeRunner,
  options?: SimpleStreamOptions,
): Promise<readonly AssistantMessageEvent[]> {
  const runtime = trackRuntime(
    createProviderRuntime(resolveProviderSettings({}), { executeEpisode }),
  );

  const stream = createAssistantMessageEventStream();

  runtime.startEpisode(stream, TEST_MODEL, userContext("hello"), options);

  return collectStream(stream);
}

function textOf(event: ErrorEvent): string {
  return event.error.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function thinkingOf(event: ErrorEvent): string {
  return event.error.content
    .map((block) => (block.type === "thinking" ? block.thinking : ""))
    .join("");
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((done) => setTimeout(done, 10));
  }

  return predicate();
}

function readIfExists(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

beforeEach(() => {
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-runtime-test-"));
  process.env.XDG_STATE_HOME = join(workDir, "state");
  delete process.env.AGY_STUB_CANCEL_FILE;
  delete process.env.AGY_STUB_PID_FILE;
  unhandledRejections = 0;
  process.on("unhandledRejection", onUnhandledRejection);
});

afterEach(async () => {
  await Promise.all(runtimes.map((runtime) => runtime.shutdown()));
  runtimes = [];
  // Give late rejections a chance to surface before asserting none happened.
  await new Promise((done) => setTimeout(done, 20));
  process.off("unhandledRejection", onUnhandledRejection);

  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  rmSync(workDir, { recursive: true, force: true });
  expect(unhandledRejections).toBe(0);
});

describe("provider-runtime defects", () => {
  it("maps Effect.die to exactly one error terminal event", async () => {
    const events = await runWithSeam(() => Effect.die(new Error("boom-defect")));
    const errorEvent = expectSingleError(events);

    expect(errorEvent.reason).toBe("error");
    expect(errorEvent.error.errorMessage).toContain("boom-defect");
    expect(unhandledRejections).toBe(0);
  });

  it("maps a synchronous throw inside Effect.sync to exactly one error terminal event", async () => {
    const events = await runWithSeam(() =>
      Effect.sync(() => {
        throw new Error("sync-boom");
      }),
    );

    const errorEvent = expectSingleError(events);

    expect(errorEvent.reason).toBe("error");
    expect(errorEvent.error.errorMessage).toContain("sync-boom");
    expect(unhandledRejections).toBe(0);
  });
});

describe("provider-runtime aborts", () => {
  it("never enters the episode when the signal is already aborted", async () => {
    const controller = new AbortController();
    let entered = 0;

    controller.abort();

    const events = await runWithSeam(
      () =>
        Effect.sync(() => {
          entered += 1;
        }),
      { signal: controller.signal },
    );

    const errorEvent = expectSingleError(events);

    expect(entered).toBe(0);
    expect(errorEvent.reason).toBe("aborted");
    expect(errorEvent.error.stopReason).toBe("aborted");
  });

  it("aborts mid-stream against the agy stub and keeps partial output", async () => {
    const cancelFile = join(workDir, "cancel.txt");

    process.env.AGY_STUB_CANCEL_FILE = cancelFile;

    const runtime = trackRuntime(
      createProviderRuntime(resolveProviderSettings({ PI_AGY_CLI_BIN: STUB_BIN })),
    );

    const controller = new AbortController();
    const stream = createAssistantMessageEventStream();

    runtime.startEpisode(stream, TEST_MODEL, userContext("partial-hang"), {
      sessionId: "sess-partial-hang",
      signal: controller.signal,
    });

    const events: AssistantMessageEvent[] = [];
    let abortScheduled = false;

    for await (const event of stream) {
      events.push(event);

      if (
        !abortScheduled &&
        event.type === "text_delta" &&
        event.delta.includes("PARTIAL-BEFORE-ABORT")
      ) {
        abortScheduled = true;
        // Let the trailing usage_update arrive before aborting.
        setTimeout(() => controller.abort(), 40);
      }
    }

    expect(abortScheduled).toBe(true);

    const errorEvent = expectSingleError(events);

    expect(errorEvent.reason).toBe("aborted");
    expect(thinkingOf(errorEvent)).toContain("PARTIAL-THOUGHT");
    expect(textOf(errorEvent)).toContain("PARTIAL-BEFORE-ABORT");
    expect(errorEvent.error.usage.totalTokens).toBe(42);

    const cancelled = await waitFor(
      () => readIfExists(cancelFile).includes("stub-session-1"),
      1_000,
    );

    expect(cancelled).toBe(true);
  });
});

describe("provider-runtime mid-stream errors", () => {
  it("preserves partial output when the agy stub fails mid-turn", async () => {
    const runtime = trackRuntime(
      createProviderRuntime(resolveProviderSettings({ PI_AGY_CLI_BIN: STUB_BIN })),
    );

    const stream = createAssistantMessageEventStream();

    runtime.startEpisode(stream, TEST_MODEL, userContext("partial-fail"), {
      sessionId: "sess-partial-fail",
    });

    const errorEvent = expectSingleError(await collectStream(stream));

    expect(errorEvent.reason).toBe("error");
    expect(errorEvent.error.errorMessage).toContain("stub partial failure");
    expect(thinkingOf(errorEvent)).toContain("PARTIAL-THOUGHT");
    expect(textOf(errorEvent)).toContain("PARTIAL-BEFORE-ERROR");
    expect(errorEvent.error.usage.totalTokens).toBe(55);
  });

  it("preserves partial output pushed through the bridge before a typed failure", async () => {
    const events = await runWithSeam((request) =>
      Effect.suspend(() => {
        request.bridge?.handleEvent({ type: "thinking_delta", thinking: "seam-thought" });
        request.bridge?.handleEvent({ type: "text_delta", text: "seam-text" });
        request.bridge?.handleEvent({
          type: "usage",
          input: 7,
          output: 3,
          cacheRead: 1,
          cacheWrite: 0,
          totalTokens: 10,
        });

        return Effect.fail(new AgyProcessError({ message: "seam failure" }));
      }),
    );

    const errorEvent = expectSingleError(events);

    expect(errorEvent.reason).toBe("error");
    expect(errorEvent.error.errorMessage).toBe("seam failure");
    expect(errorEvent.error.content).toEqual([
      { type: "thinking", thinking: "seam-thought" },
      { type: "text", text: "seam-text" },
    ]);
    expect(errorEvent.error.usage).toMatchObject({
      input: 7,
      output: 3,
      cacheRead: 1,
      cacheWrite: 0,
      totalTokens: 10,
    });
  });
});

describe("provider-runtime typed failures", () => {
  it("maps every typed error and keeps secrets out of the trace file", async () => {
    const processEvent = expectSingleError(
      await runWithSeam(() =>
        Effect.fail(
          new AgyProcessError({
            message: "SECRET-WIRE-FAIL",
            stderr: "Bearer secret-token-xyz",
          }),
        ),
      ),
    );

    expect(processEvent.reason).toBe("error");
    expect(processEvent.error.errorMessage).toBe("SECRET-WIRE-FAIL");

    const abortedEvent = expectSingleError(
      await runWithSeam(() => Effect.fail(new AgyAbortedError({ reason: "user cancelled" }))),
    );

    expect(abortedEvent.reason).toBe("aborted");
    expect(abortedEvent.error.errorMessage).toBe("user cancelled");

    const timeoutEvent = expectSingleError(
      await runWithSeam(() => Effect.fail(new AgyTimeoutError({ timeoutMs: 5000 }))),
    );

    expect(timeoutEvent.reason).toBe("error");
    expect(timeoutEvent.error.errorMessage).toContain("5000 ms");

    const defectEvent = expectSingleError(
      await runWithSeam(() => Effect.die(new Error("boom-defect"))),
    );

    expect(defectEvent.error.errorMessage).toContain("boom-defect");

    const traceFile = traceFileForDate();

    expect(traceFile.startsWith(workDir)).toBe(true);
    expect(existsSync(traceFile)).toBe(true);

    const trace = readFileSync(traceFile, "utf8");

    expect(trace).toContain("episode.exit");

    for (const secret of ["SECRET-WIRE-FAIL", "Bearer", "secret-token-xyz", "boom-defect"]) {
      expect(trace).not.toContain(secret);
    }
  });
});

describe("provider-runtime terminal idempotency", () => {
  it("ignores a typed failure after the episode already emitted done", async () => {
    const events = await runWithSeam((request) =>
      Effect.suspend(() => {
        request.bridge?.handleEvent({ type: "text_delta", text: "finished" });
        request.bridge?.handleEvent({ type: "done", stopReason: "stop" });

        return Effect.fail(new AgyProcessError({ message: "late error" }));
      }),
    );

    const terminalEvents = terminalEventsOf(events);

    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]?.type).toBe("done");
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  it("ignores a defect after the episode already emitted done", async () => {
    const events = await runWithSeam((request) =>
      Effect.suspend(() => {
        request.bridge?.handleEvent({ type: "done", stopReason: "stop" });

        return Effect.die(new Error("late defect"));
      }),
    );

    const terminalEvents = terminalEventsOf(events);

    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]?.type).toBe("done");
    expect(events.some((event) => event.type === "error")).toBe(false);
  });
});
