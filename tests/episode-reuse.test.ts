import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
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
  ModelSelectEvent,
  ProviderConfig,
  SessionCompactEvent,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import registerExtension from "../index.ts";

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

const ENV_KEYS = ["XDG_STATE_HOME", "AGY_STUB_PID_FILE", "PI_AGY_CLI_BIN"] as const;

type EnvKey = (typeof ENV_KEYS)[number];

type RetireHook = "session_start" | "model_select" | "session_tree" | "session_compact";

const RETIRE_HOOKS: readonly RetireHook[] = [
  "session_start",
  "model_select",
  "session_tree",
  "session_compact",
];

type HookEvent =
  | SessionStartEvent
  | Pick<ModelSelectEvent, "type" | "previousModel" | "source">
  | SessionTreeEvent
  | Pick<SessionCompactEvent, "type" | "fromExtension" | "reason" | "willRetry">
  | SessionShutdownEvent;

interface HookContext {
  readonly sessionManager: { readonly getSessionId: () => string };
}

type HookHandler = (event: HookEvent, ctx: HookContext) => Promise<void> | void;

type StreamSimple = NonNullable<ProviderConfig["streamSimple"]>;

type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;

interface FakePi {
  readonly api: ExtensionAPI;
  readonly invoke: (event: HookEvent, sessionId: string) => Promise<void>;
  readonly streamSimple: () => StreamSimple;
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
  };
}

function hookEvent(hook: RetireHook): HookEvent {
  switch (hook) {
    case "session_start":
      return { type: "session_start", reason: "new" };
    case "model_select":
      return { type: "model_select", previousModel: undefined, source: "set" };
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

async function runTurn(context: Context, sessionId: string): Promise<DoneEvent> {
  if (!pi) throw new Error("fake pi is not initialized");
  const stream = pi.streamSimple()(TEST_MODEL, normalizeContext(context), { sessionId });

  for await (const event of stream) {
    if (event.type === "done") return event;

    if (event.type === "error") {
      throw new Error(event.error.errorMessage ?? `turn ended with ${event.reason}`);
    }
  }

  throw new Error("stream ended without a terminal event");
}

describe("episode warm reuse via index.ts", () => {
  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-reuse-"));

    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    process.env.XDG_STATE_HOME = join(workDir, "state");
    process.env.AGY_STUB_PID_FILE = join(workDir, "pids.txt");
    process.env.PI_AGY_CLI_BIN = resolve("tests/e2e/agy-stub.cjs");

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
});
