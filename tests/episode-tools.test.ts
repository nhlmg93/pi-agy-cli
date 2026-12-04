import { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context as PiContext,
  type Message,
  type Model,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Cause, Effect, Exit, Option, Scope } from "effect";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { ParkedProcess, ProcessPool } from "../src/agy-process-pool.ts";
import type { AgyProcessHandle } from "../src/agy-process.ts";
import { runEpisode } from "../src/episode.ts";
import { AgyProcessError } from "../src/errors.ts";
import type { LoopbackMcpServer } from "../src/mcp-inband.ts";
import { resolveProviderSettings } from "../src/provider-env.ts";
import { createProviderRuntime, type ProviderRuntime } from "../src/provider-runtime.ts";

type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;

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

const READ_TOOL: Tool = {
  name: "read",
  description: "Read a file",
  parameters: Type.Object({ path: Type.String() }),
};

const BASH_TOOL: Tool = {
  name: "bash",
  description: "Run a shell command",
  parameters: Type.Object({ command: Type.String() }),
};

const ENV_KEYS = ["XDG_STATE_HOME", "AGY_STUB_PID_FILE", "HOME"] as const;
const stubBin = resolve("tests/e2e/agy-stub.cjs");
const savedEnv = new Map<string, string | undefined>();
const openScopes: Scope.Closeable[] = [];
let workDir = "";
let pidFile = "";
let runtime: ProviderRuntime | undefined;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-episode-tools-"));
  pidFile = join(workDir, "pids.txt");

  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }

  process.env.XDG_STATE_HOME = join(workDir, "state");
  process.env.AGY_STUB_PID_FILE = pidFile;
  // Keeps agy session-db telemetry lookups away from the real home directory.
  process.env.HOME = join(workDir, "home");
  runtime = createProviderRuntime(resolveProviderSettings({ PI_AGY_CLI_BIN: stubBin }));
});

afterEach(async () => {
  await runtime?.shutdown();
  runtime = undefined;

  for (const scope of openScopes.splice(0)) {
    await Effect.runPromiseExit(Scope.close(scope, Exit.void));
  }

  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  savedEnv.clear();
  rmSync(workDir, { recursive: true, force: true });
});

function activeRuntime(): ProviderRuntime {
  if (!runtime) throw new Error("provider runtime not initialised");

  return runtime;
}

async function collect(
  context: PiContext,
  sessionId: string,
): Promise<readonly AssistantMessageEvent[]> {
  const stream = createAssistantMessageEventStream();
  activeRuntime().startEpisode(stream, TEST_MODEL, context, { sessionId });
  const events: AssistantMessageEvent[] = [];

  for await (const event of stream) {
    events.push(event);
  }

  return events;
}

function requireDone(events: readonly AssistantMessageEvent[]): DoneEvent {
  for (const event of events) {
    if (event.type === "done") return event;

    if (event.type === "error") {
      throw new Error(`episode failed: ${event.error.errorMessage ?? event.reason}`);
    }
  }

  throw new Error(`no done event in [${events.map((e) => e.type).join(", ")}]`);
}

function toolCallsOf(message: AssistantMessage): readonly ToolCall[] {
  const calls: ToolCall[] = [];

  for (const block of message.content) {
    if (block.type === "toolCall") calls.push(block);
  }

  return calls;
}

function replyTextOf(message: AssistantMessage): string {
  let text = "";

  for (const block of message.content) {
    if (block.type === "text") text += block.text;
  }

  return text;
}

function singleToolCall(done: DoneEvent, name: string): ToolCall {
  const calls = toolCallsOf(done.message);

  expect(calls.map((call) => call.name)).toEqual([name]);
  const [call] = calls;

  if (!call) throw new Error(`missing ${name} tool call`);

  return call;
}

function userMessage(content: string): Message {
  return { role: "user", content, timestamp: 1 };
}

function toolResult(call: ToolCall, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 2,
  };
}

function spawnedPids(): readonly string[] {
  if (!existsSync(pidFile)) return [];
  const pids: string[] = [];

  for (const line of readFileSync(pidFile, "utf8").split("\n")) {
    if (line.trim()) pids.push(line.trim());
  }

  return pids;
}

function makeStubMcp(): LoopbackMcpServer {
  const url = "http://127.0.0.1:1/mcp/test";

  return {
    url,
    mcpServerConfig: { type: "http", name: "pi-tools", url, headers: [] },
    setTools: () => {},
    getAdvertisedToolNames: () => new Set<string>(),
    setOnToolCall: () => {},
    resolveToolCall: () => false,
    // agy still holds an unanswered tools/call, yet nothing is buffered for delivery.
    hasPendingToolCalls: () => true,
    pendingToolCallIds: () => ["pi-mcp-1"],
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
      model: TEST_MODEL.id,
      agyModelId: "gemini-4-neon-high",
      cwd: process.cwd(),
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

describe("episode tool handoff", () => {
  it("delivers a tool call that arrives after the batch window on the next handoff", async () => {
    const tools = [READ_TOOL, BASH_TOOL];
    const user1 = userMessage("staggered:60:read,bash");
    const done1 = requireDone(await collect({ tools, messages: [user1] }, "sess-staggered"));

    expect(done1.reason).toBe("toolUse");
    const readCall = singleToolCall(done1, "read");

    // `bash` starts 60 ms after `read`, so it lands while the process is parked.
    await sleep(80);

    const readResult = toolResult(readCall, "READ-OK");

    const done2 = requireDone(
      await collect({ tools, messages: [user1, done1.message, readResult] }, "sess-staggered"),
    );

    expect(done2.reason).toBe("toolUse");
    const bashCall = singleToolCall(done2, "bash");

    const done3 = requireDone(
      await collect(
        {
          tools,
          messages: [
            user1,
            done1.message,
            readResult,
            done2.message,
            toolResult(bashCall, "BASH-OK"),
          ],
        },
        "sess-staggered",
      ),
    );

    expect(done3.reason).toBe("stop");
    expect(replyTextOf(done3.message)).toContain("TOOL-DONE READ-OK|BASH-OK");
    expect(spawnedPids()).toHaveLength(1);
  });

  it("hands off a tool call that agy raced ahead of its prompt end", async () => {
    const tools = [READ_TOOL];
    const user1 = userMessage("premature-end:read");
    const done1 = requireDone(await collect({ tools, messages: [user1] }, "sess-premature"));

    expect(done1.reason).toBe("toolUse");
    const readCall = singleToolCall(done1, "read");

    const done2 = requireDone(
      await collect(
        { tools, messages: [user1, done1.message, toolResult(readCall, "READ-OK")] },
        "sess-premature",
      ),
    );

    expect(done2.reason).toBe("stop");
    expect(spawnedPids()).toHaveLength(1);
  });

  it("fails instead of finishing when the prompt ends with unresolved pending tool calls", async () => {
    const scope = await Effect.runPromise(Scope.make());
    openScopes.push(scope);

    const fake: ParkedProcess = {
      handle: makeStubHandle(),
      scope,
      acknowledgedPrefixLength: 0,
      acknowledgedHistoryHash: "",
      pendingToolCallIds: [],
      currentAgyModelId: "gemini-4-neon-high",
      systemPrompt: "",
      toolDigests: new Map(),
      metaFloorIdx: 0,
      lastStepIdx: -1,
    };

    const parkedSessions: string[] = [];
    const retired: ParkedProcess[] = [];

    const pool: ProcessPool = {
      take: () => Effect.succeed(undefined),
      launch: () => Effect.succeed(fake),
      park: (sessionKey) =>
        Effect.sync(() => {
          parkedSessions.push(sessionKey);
        }),
      retireInBackground: (parked) =>
        Effect.sync(() => {
          retired.push(parked);
        }),
      withSessionLease: (_sessionKey, effect) => effect,
      retireSession: () => Effect.void,
      shutdown: () => Effect.void,
    };

    const stream = createAssistantMessageEventStream();

    const exit = await Effect.runPromiseExit(
      runEpisode({
        stream,
        model: TEST_MODEL,
        context: { tools: [READ_TOOL], messages: [userMessage("tool:read")] },
        options: { sessionId: "sess-direct" },
        settings: resolveProviderSettings({ PI_AGY_CLI_BIN: "agy-fake" }),
        pool,
      }),
    );

    const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    const error = Option.getOrUndefined(failure);

    expect(error).toBeInstanceOf(AgyProcessError);
    expect(error?.message).toContain("unresolved pending MCP tool calls");
    expect(retired).toEqual([fake]);
    expect(parkedSessions).toEqual([]);

    stream.end();
    const eventTypes: string[] = [];

    for await (const event of stream) {
      eventTypes.push(event.type);
    }

    expect(eventTypes).not.toContain("done");
  });

  it("keeps the warm handoff for tool results under the size limit", async () => {
    const tools = [READ_TOOL];
    const user1 = userMessage("tool:read");
    const done1 = requireDone(await collect({ tools, messages: [user1] }, "sess-small-result"));
    const readCall = singleToolCall(done1, "read");

    const done2 = requireDone(
      await collect(
        { tools, messages: [user1, done1.message, toolResult(readCall, "x".repeat(8_000))] },
        "sess-small-result",
      ),
    );

    expect(done2.reason).toBe("stop");
    expect(replyTextOf(done2.message)).toContain("TOOL-DONE");
    expect(spawnedPids()).toHaveLength(1);
  });

  it("respawns instead of handing off a tool result over MAX_HANDOFF_RESULT_BYTES", async () => {
    const tools = [READ_TOOL];
    // Padding pushes the first prompt out of the respawn replay budget, so the fresh
    // stub sees only the oversized result and does not re-issue `tool:read`.
    const user1 = userMessage(`tool:read ${"x".repeat(20_000)}`);
    const done1 = requireDone(await collect({ tools, messages: [user1] }, "sess-large-result"));
    const readCall = singleToolCall(done1, "read");
    const largeResult = "😀".repeat(40_000);

    expect(Buffer.byteLength(largeResult, "utf8")).toBe(160_000);

    const done2 = requireDone(
      await collect(
        { tools, messages: [user1, done1.message, toolResult(readCall, largeResult)] },
        "sess-large-result",
      ),
    );

    expect(done2.reason).toBe("stop");
    expect(replyTextOf(done2.message)).toContain("PORT-OK");
    expect(spawnedPids()).toHaveLength(2);
  });
});
