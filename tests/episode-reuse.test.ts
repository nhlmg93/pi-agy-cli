import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  isContextOverflow,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Message,
  type Model,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ProviderConfig,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import registerExtension from "../index.ts";
import { estimateReplayTokens } from "../src/pi-context.ts";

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

const READ_TOOL = {
  name: "read",
  description: "Read a file",
  parameters: Type.Object({ path: Type.String() }),
};

const TURN_TIMEOUT_MS = 30_000;

const ENV_KEYS = [
  "XDG_STATE_HOME",
  "AGY_STUB_PID_FILE",
  "AGY_STUB_MODEL_FILE",
  "AGY_STUB_PROMPT_FILE",
  "AGY_STUB_TOOL_RESULT_FILE",
  "PI_AGY_CLI_BIN",
  "HOME",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

type RetireHook = "session_start" | "session_tree" | "session_compact";

const RETIRE_HOOKS: readonly RetireHook[] = ["session_start", "session_tree", "session_compact"];

type HookEvent =
  | SessionStartEvent
  | SessionTreeEvent
  | Pick<SessionCompactEvent, "type" | "fromExtension" | "reason" | "willRetry">
  | SessionShutdownEvent;

interface HookContext {
  readonly sessionManager: { readonly getSessionId: () => string };
}

type HookHandler = (event: HookEvent, ctx: HookContext) => Promise<void> | void;

type StreamSimple = NonNullable<ProviderConfig["streamSimple"]>;

type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;

type ErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

interface FakePi {
  readonly api: ExtensionAPI;
  readonly invoke: (event: HookEvent, sessionId: string) => Promise<void>;
  readonly streamSimple: () => StreamSimple;
  readonly hasHandler: (event: string) => boolean;
}

function createFakePi(): FakePi {
  const handlers = new Map<string, HookHandler>();
  let registeredStream: StreamSimple | undefined;

  const fake = {
    on: (event: string, handler: HookHandler) => {
      handlers.set(event, handler);

      return () => {
        handlers.delete(event);
      };
    },
    registerCommand: () => undefined,
    registerProvider: (_name: string, config: ProviderConfig) => {
      registeredStream = config.streamSimple;
    },
  };

  // SAFETY: index.ts only calls on/registerCommand/registerProvider on the API it receives,
  // and pi's overloaded `on` signature cannot be implemented by a single typed function.
  const api: ExtensionAPI = fake as any;

  return {
    api,
    invoke: async (event, sessionId) => {
      const handler = handlers.get(event.type);

      if (!handler) throw new Error(`no ${event.type} handler registered`);
      await handler(event, { sessionManager: { getSessionId: () => sessionId } });
    },
    streamSimple: () => {
      if (!registeredStream) throw new Error("provider streamSimple was not registered");

      return registeredStream;
    },
    hasHandler: (event) => handlers.has(event),
  };
}

function hookEvent(hook: RetireHook): HookEvent {
  switch (hook) {
    case "session_start":
      return { type: "session_start", reason: "new" };
    case "session_tree":
      return { type: "session_tree", newLeafId: "leaf-2", oldLeafId: "leaf-1" };
    case "session_compact":
      return {
        type: "session_compact",
        fromExtension: false,
        reason: "manual",
        willRetry: false,
      };
  }
}

function user(text: string, timestamp: number): UserMessage {
  return { role: "user", content: text, timestamp };
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 5,
  };
}

function replyText(message: AssistantMessage): string {
  let text = "";

  for (const block of message.content) {
    if (block.type === "text") text += block.text;
  }

  return text;
}

let workDir = "";
let pi: FakePi | undefined;
const savedEnv = new Map<EnvKey, string | undefined>();

function readPids(): readonly string[] {
  const pidFile = join(workDir, "pids.txt");

  if (!existsSync(pidFile)) return [];

  return readFileSync(pidFile, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

interface TurnOptions {
  readonly model?: Model<Api>;
  /** Aborts the turn once streamed text contains this marker. */
  readonly abortOnText?: string;
}

async function runTurnTerminal(
  context: Context,
  sessionId: string,
  options: TurnOptions = {},
): Promise<DoneEvent | ErrorEvent> {
  if (!pi) throw new Error("fake pi is not initialized");
  const controller = new AbortController();

  const stream = pi.streamSimple()(options.model ?? TEST_MODEL, normalizeContext(context), {
    sessionId,
    signal: controller.signal,
  });

  for await (const event of stream) {
    if (
      options.abortOnText &&
      event.type === "text_delta" &&
      event.delta.includes(options.abortOnText)
    ) {
      controller.abort();
    }

    if (event.type === "done" || event.type === "error") return event;
  }

  throw new Error("stream ended without a terminal event");
}

async function runTurn(
  context: Context,
  sessionId: string,
  model?: Model<Api>,
): Promise<DoneEvent> {
  const event = await runTurnTerminal(context, sessionId, { model });

  if (event.type === "error") {
    throw new Error(event.error.errorMessage ?? `turn ended with ${event.reason}`);
  }

  return event;
}

function readLines(name: string): readonly string[] {
  const file = join(workDir, name);

  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

const decodePromptRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

/** Full text of every session/prompt the stub received, in order. */
function readPrompts(): readonly string[] {
  return readLines("prompts.jsonl").map((line) => decodePromptRecord(line));
}

function longHistory(turns: number, padBytes: number): Message[] {
  const messages: Message[] = [];

  for (let i = 0; i < turns; i++) {
    const n = String(i).padStart(4, "0");

    messages.push(user(`ASK-${n} ${"q".repeat(padBytes)}`, i));
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `ANSWER-${n} ${"a".repeat(padBytes)}` }],
      api: "pi-agy-cli",
      provider: "pi-agy-cli",
      model: TEST_MODEL.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: i,
    });
  }

  return messages;
}

describe("episode warm reuse via index.ts", () => {
  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-reuse-"));

    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    process.env.XDG_STATE_HOME = join(workDir, "state");
    process.env.AGY_STUB_PID_FILE = join(workDir, "pids.txt");
    process.env.PI_AGY_CLI_BIN = resolve("tests/e2e/agy-stub.cjs");
    process.env.AGY_STUB_MODEL_FILE = join(workDir, "models.txt");
    process.env.AGY_STUB_PROMPT_FILE = join(workDir, "prompts.jsonl");
    process.env.AGY_STUB_TOOL_RESULT_FILE = join(workDir, "tool-results.jsonl");
    // Keeps agy session-db telemetry lookups away from the real home directory.
    process.env.HOME = join(workDir, "home");

    pi = createFakePi();
    registerExtension(pi.api);
  });

  afterEach(async () => {
    try {
      await pi?.invoke({ type: "session_shutdown", reason: "quit" }, "default");
    } finally {
      pi = undefined;

      for (const key of ENV_KEYS) {
        const previous = savedEnv.get(key);

        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }

      savedEnv.clear();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it(
    "reuses the warm process when the acknowledged history prefix matches",
    async () => {
      const user1 = user("hello", 1);
      const done1 = await runTurn({ messages: [user1] }, "sess-warm");

      expect(done1.reason).toBe("stop");
      expect(readPids()).toHaveLength(1);

      const done2 = await runTurn(
        { messages: [user1, done1.message, user("follow up", 2)] },
        "sess-warm",
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "spawns fresh when an earlier user message is edited at the same history length",
    async () => {
      const user1 = user("hello", 1);
      const done1 = await runTurn({ messages: [user1] }, "sess-edit-user");

      expect(readPids()).toHaveLength(1);

      const done2 = await runTurn(
        { messages: [user("hello again", 1), done1.message, user("follow up", 2)] },
        "sess-edit-user",
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(2);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "spawns fresh when the prior assistant reply is edited at the same history length",
    async () => {
      const user1 = user("hello", 1);
      const done1 = await runTurn({ messages: [user1] }, "sess-edit-assistant");

      expect(readPids()).toHaveLength(1);

      const modifiedAssistant: AssistantMessage = {
        ...done1.message,
        content: [{ type: "text", text: "EDITED-REPLY" }],
      };

      const done2 = await runTurn(
        { messages: [user1, modifiedAssistant, user("follow up", 2)] },
        "sess-edit-assistant",
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(2);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "keeps the handoff on the warm process when only ephemeral assistant fields change",
    async () => {
      const toolUser = user("tool:read", 4);
      const doneTool1 = await runTurn({ tools: [READ_TOOL], messages: [toolUser] }, "sess-handoff");

      expect(doneTool1.reason).toBe("toolUse");
      expect(doneTool1.message.stopReason).toBe("toolUse");
      expect(readPids()).toHaveLength(1);

      const call = doneTool1.message.content.find((block) => block.type === "toolCall");

      if (!call || call.type !== "toolCall") throw new Error("missing toolCall block");

      const reloadedAssistant: AssistantMessage = {
        ...doneTool1.message,
        timestamp: 9_999_999,
        durationMs: 4_321,
        usage: { ...doneTool1.message.usage, totalTokens: 999 },
      };

      const messages: Message[] = [toolUser, reloadedAssistant, toolResult(call.id, "FILE-42")];
      const doneTool2 = await runTurn({ tools: [READ_TOOL], messages }, "sess-handoff");

      expect(replyText(doneTool2.message)).toContain("TOOL-DONE FILE-42");
      expect(readPids()).toHaveLength(1);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "retires the warm process on every lifecycle hook",
    async () => {
      let expectedPids = 0;

      for (const hook of RETIRE_HOOKS) {
        const sessionId = `sess-hook-${hook}`;
        const user1 = user("hello", 1);
        const done1 = await runTurn({ messages: [user1] }, sessionId);

        expectedPids++;
        expect(readPids(), `${hook} turn 1`).toHaveLength(expectedPids);

        await pi?.invoke(hookEvent(hook), sessionId);

        const done2 = await runTurn(
          { messages: [user1, done1.message, user("follow up", 2)] },
          sessionId,
        );

        expectedPids++;
        expect(replyText(done2.message), hook).toContain("PORT-OK");
        expect(readPids(), `${hook} turn 2`).toHaveLength(expectedPids);
      }
    },
    TURN_TIMEOUT_MS * 2,
  );
  it(
    "does not retire the warm process on model_select",
    () => {
      expect(pi?.hasHandler("model_select")).toBe(false);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "keeps the warm process when the user steers mid tool call",
    async () => {
      const toolUser = user("tool:read", 1);
      const done1 = await runTurn({ tools: [READ_TOOL], messages: [toolUser] }, "sess-steer");
      const call = done1.message.content.find((block) => block.type === "toolCall");

      if (!call || call.type !== "toolCall") throw new Error("missing toolCall block");

      const done2 = await runTurn(
        {
          tools: [READ_TOOL],
          messages: [
            toolUser,
            done1.message,
            toolResult(call.id, "FILE-42"),
            user("STEER-NOTE", 6),
          ],
        },
        "sess-steer",
      );

      expect(replyText(done2.message)).toContain("TOOL-DONE FILE-42");
      expect(readPids()).toHaveLength(1);

      const delivered = readLines("tool-results.jsonl").at(-1) ?? "[]";

      expect(delivered).toContain("FILE-42");
      expect(delivered).toContain("while you were working");
      expect(delivered).toContain("STEER-NOTE");
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "keeps the warm process after the user interrupts a turn",
    async () => {
      const user1 = user("hang", 1);

      const aborted = await runTurnTerminal({ messages: [user1] }, "sess-abort", {
        abortOnText: "hanging",
      });

      expect(aborted.type).toBe("error");

      if (aborted.type !== "error") throw new Error("expected an aborted turn");
      expect(aborted.reason).toBe("aborted");

      const done2 = await runTurn(
        { messages: [user1, aborted.error, user("after the interrupt", 2)] },
        "sess-abort",
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);
      expect(readPrompts().at(-1)).toBe("after the interrupt");
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "retires the process when agy ignores the cancel",
    async () => {
      const user1 = user("stubborn-hang", 1);

      const aborted = await runTurnTerminal({ messages: [user1] }, "sess-stubborn", {
        abortOnText: "hanging",
      });

      if (aborted.type !== "error") throw new Error("expected an aborted turn");

      const done2 = await runTurn(
        { messages: [user1, aborted.error, user("after the interrupt", 2)] },
        "sess-stubborn",
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(2);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "keeps the warm process when a turn fails and pi retries it",
    async () => {
      const user1 = user("failturn", 1);
      const failed = await runTurnTerminal({ messages: [user1] }, "sess-fail");

      expect(failed.type).toBe("error");

      const retried = await runTurn({ messages: [user1] }, "sess-fail");

      expect(replyText(retried.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);
      expect(readPrompts().at(-1)).toMatch(/Continue from where you left off/);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "switches models in place on the warm process",
    async () => {
      const user1 = user("hello", 1);
      const done1 = await runTurn({ messages: [user1] }, "sess-model");

      const orchestrator: Model<Api> = {
        ...TEST_MODEL,
        id: "gemini-pro-orchestrator-neon",
        name: "Orchestrator (Neon)",
      };

      const done2 = await runTurn(
        { messages: [user1, done1.message, user("follow up", 2)] },
        "sess-model",
        orchestrator,
      );

      expect(replyText(done2.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);
      expect(readLines("models.txt").at(-1)).toBe("gemini-pro-orchestrator-neon");
      expect(readPrompts().at(-1)).toBe("follow up");
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "respawns when switching to a model from another vendor",
    async () => {
      const user1 = user("hello", 1);
      const done1 = await runTurn({ messages: [user1] }, "sess-vendor");
      const claude: Model<Api> = { ...TEST_MODEL, id: "claude-opus-5-5", name: "Claude Opus 5.5" };

      await runTurn(
        { messages: [user1, done1.message, user("follow up", 2)] },
        "sess-vendor",
        claude,
      );

      expect(readPids()).toHaveLength(2);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "replays the whole history into a fresh process",
    async () => {
      const history = longHistory(30, 8_000);

      const done = await runTurn(
        { systemPrompt: "SYSTEM-RULES", messages: [...history, user("final question", 99)] },
        "sess-replay",
      );

      expect(replyText(done.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);

      const prompts = readPrompts();
      const replayed = prompts.join("\n");

      expect(prompts.length).toBeGreaterThan(2);
      expect(prompts[0]).toMatch(/^\[pi context part 1\/\d+\. /);
      expect(prompts.at(-1)).toMatch(/^\[pi context part (\d+)\/\1 \(final\)/);
      expect(prompts.at(-1)?.endsWith("USER:\nfinal question")).toBe(true);
      expect(replayed).toContain("SYSTEM-RULES");

      for (let i = 0; i < 30; i++) {
        const n = String(i).padStart(4, "0");

        expect(replayed, `ASK-${n}`).toContain(`ASK-${n} `);
        expect(replayed, `ANSWER-${n}`).toContain(`ANSWER-${n} `);
      }
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "reports pi's whole conversation size when agy holds less",
    async () => {
      const context: Context = { messages: [...longHistory(10, 8_000), user("question", 99)] };
      const done = await runTurn(context, "sess-usage");

      expect(done.message.usage.totalTokens).toBeGreaterThanOrEqual(
        estimateReplayTokens(normalizeContext(context)),
      );
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "asks pi to compact instead of replaying more than the model's window",
    async () => {
      // ~240k tokens of history against TEST_MODEL's 200k window.
      const context: Context = {
        tools: [READ_TOOL],
        messages: [...longHistory(60, 8_000), user("question", 99)],
      };

      const failed = await runTurnTerminal(context, "sess-overflow");

      if (failed.type !== "error") throw new Error("expected an overflow error");

      expect(failed.reason).toBe("error");
      expect(isContextOverflow(failed.error, TEST_MODEL.contextWindow)).toBe(true);
      expect(readPids()).toHaveLength(0);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "still replays pi's tool-less summary requests that exceed the window",
    async () => {
      const done = await runTurn(
        { messages: [...longHistory(60, 8_000), user("summarize", 99)] },
        "sess-summary",
      );

      expect(replyText(done.message)).toContain("PORT-OK");
      expect(readPids()).toHaveLength(1);
    },
    TURN_TIMEOUT_MS,
  );
});
