import type {
  AssistantMessage,
  JsonObject,
  Message,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vite-plus/test";
import {
  buildAcpPromptBlocks,
  buildFlatPrompt,
  buildLatestUserPrompt,
  buildSpawnPrompts,
  buildTurnPrompt,
  computeHistoryHash,
  estimateReplayTokens,
  exceedsHandoffResultLimit,
  extractHandoffInput,
  extractTrailingToolResults,
  historyHashOfPrefix,
  MAX_HANDOFF_RESULT_BYTES,
  measureToolResultBytes,
  neutralizeAgySlashCommands,
  PRELUDE_CHUNK_BYTES,
  REPLAY_BUDGET_BYTES,
  type IncomingToolResult,
  type PiInputContext,
} from "../src/pi-context.ts";

const TRUNCATION_MARKER = "[...truncated]";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function usageOf(totalTokens: number, costTotal: number): Usage {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  };
}

interface UserParts {
  readonly text: string;
  readonly imageData: string;
  readonly imageMimeType: string;
  readonly timestamp: number;
}

const BASE_USER: UserParts = {
  text: "hello",
  imageData: "AAAA",
  imageMimeType: "image/png",
  timestamp: 1,
};

function userMessage(parts: UserParts): UserMessage {
  return {
    role: "user",
    content: [
      { type: "text", text: parts.text },
      { type: "image", data: parts.imageData, mimeType: parts.imageMimeType },
    ],
    timestamp: parts.timestamp,
  };
}

interface AssistantParts {
  readonly thinking: string;
  readonly text: string;
  readonly callId: string;
  readonly callName: string;
  readonly callArguments: JsonObject;
}

const BASE_ASSISTANT: AssistantParts = {
  thinking: "plan the read",
  text: "reading now",
  callId: "tc-1",
  callName: "read",
  callArguments: { path: "a.ts", options: { limit: 10, offset: 0 } },
};

function assistantMessage(parts: AssistantParts): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: parts.thinking, thinkingSignature: "think-sig-a" },
      { type: "text", text: parts.text, textSignature: "text-sig-a" },
      {
        type: "toolCall",
        id: parts.callId,
        name: parts.callName,
        arguments: parts.callArguments,
        thoughtSignature: "thought-sig-a",
      },
    ],
    api: "pi-agy-cli",
    provider: "pi-agy-cli",
    model: "gemini-4-neon-high",
    usage: usageOf(10, 0),
    stopReason: "toolUse",
    timestamp: 2,
  };
}

interface ToolResultParts {
  readonly toolCallId: string;
  readonly text: string;
  readonly isError: boolean;
}

const BASE_TOOL_RESULT: ToolResultParts = { toolCallId: "tc-1", text: "contents", isError: false };

function toolResultMessage(parts: ToolResultParts): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: parts.toolCallId,
    toolName: "read",
    content: [{ type: "text", text: parts.text }],
    isError: parts.isError,
    timestamp: 3,
  };
}

function baseHistory(): Message[] {
  return [
    userMessage(BASE_USER),
    assistantMessage(BASE_ASSISTANT),
    toolResultMessage(BASE_TOOL_RESULT),
  ];
}

function textResult(text: string): IncomingToolResult {
  return {
    toolCallId: "tc-1",
    toolName: "read",
    text,
    content: [{ type: "text", text }],
    isError: false,
  };
}

/** agy truncates a single prompt's assembled input after this many bytes. */
const AGY_SINGLE_INPUT_LIMIT_BYTES = 192_000;

const STAGED_HEAD =
  /^\[pi context part (\d+)\/(\d+)\. More context follows before the final request\. Do not summarize, answer, or call tools yet; reply with only OK\.\]\n\n/;

const STAGED_TAIL = /\n\n\[End of context part (\d+)\/(\d+)\. Reply with only OK\.\]$/;

const FINAL_HEAD =
  /^\[pi context part (\d+)\/(\d+) \(final\)\. Combine all \d+ parts above in order and now follow the instructions below\.\]\n\n/;

function promptText(prompt: readonly { readonly type: string; readonly text?: string }[]): string {
  return prompt.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

function expectUtf8Safe(text: string): void {
  expect(text.includes("\uFFFD")).toBe(false);
  expect(LONE_SURROGATE.test(text)).toBe(false);
  expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
}

/** Asserts the framing of a multi-part replay and returns each part's unframed body. */
function expectFramedParts(
  prompts: readonly (readonly { readonly type: string; readonly text?: string }[])[],
): readonly string[] {
  const total = prompts.length;

  expect(total).toBeGreaterThan(1);

  return prompts.map((prompt, index) => {
    const text = promptText(prompt);

    expectUtf8Safe(text);
    expect(text.includes(TRUNCATION_MARKER)).toBe(false);

    if (index < total - 1) {
      expect(utf8Length(text)).toBeLessThanOrEqual(PRELUDE_CHUNK_BYTES);
      const head = STAGED_HEAD.exec(text);
      const tail = STAGED_TAIL.exec(text);

      expect(head?.slice(1)).toEqual([String(index + 1), String(total)]);
      expect(tail?.slice(1)).toEqual([String(index + 1), String(total)]);

      return text.slice(head?.[0].length ?? 0, text.length - (tail?.[0].length ?? 0));
    }

    expect(utf8Length(text)).toBeLessThanOrEqual(REPLAY_BUDGET_BYTES);
    const head = FINAL_HEAD.exec(text);

    expect(head?.slice(1)).toEqual([String(total), String(total)]);

    return text.slice(head?.[0].length ?? 0);
  });
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** A conversation of `turns` user/assistant pairs, each carrying a unique token and `padBytes` of filler. */
function longConversation(turns: number, padBytes: number): Message[] {
  const messages: Message[] = [];

  for (let i = 0; i < turns; i++) {
    const n = String(i).padStart(4, "0");

    messages.push({ role: "user", content: `ASK-${n} ${"q".repeat(padBytes)}`, timestamp: i });
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: `ANSWER-${n} ${"a".repeat(padBytes)}` }],
      api: "pi-agy-cli",
      provider: "pi-agy-cli",
      model: "gemini-4-neon-high",
      usage: usageOf(10, 0),
      stopReason: "stop",
      timestamp: i,
    });
  }

  return messages;
}

function agyAssistant(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "pi-agy-cli",
    provider: "pi-agy-cli",
    model: "gemini-4-neon-high",
    usage: usageOf(10, 0),
    stopReason,
    timestamp: 2,
  };
}

function oversizedToolResultContext(withHeader: boolean): PiInputContext {
  const messages: Message[] = [
    { role: "user", content: "read the emoji file", timestamp: 1 },
    assistantMessage(BASE_ASSISTANT),
    toolResultMessage({ ...BASE_TOOL_RESULT, text: "😀".repeat(50_000) }),
  ];

  if (!withHeader) return { messages };

  return {
    systemPrompt: "Be concise.",
    tools: [{ name: "read", description: "Read file", parameters: Type.Object({}) }],
    messages,
  };
}

describe("pi-context", () => {
  it("flattens system prompt, tool routing, text, thinking, toolCall, and image blocks", () => {
    const prompt = buildFlatPrompt({
      systemPrompt: "Be concise.",
      tools: [{ name: "read", description: "Read file", parameters: {} }],
      messages: [
        { role: "user", content: "hello", timestamp: 1 },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "step 1" },
            { type: "text", text: "hi" },
            { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
          ],
          api: "pi-agy-cli",
          provider: "pi-agy-cli",
          model: "gemini-4-neon-high",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "user",
          content: [{ type: "image", data: "abc", mimeType: "image/png" }],
          timestamp: 3,
        },
      ],
    });

    expect(prompt).toContain("SYSTEM:\nBe concise.");
    expect(prompt).toContain("mcp_pi-tools_read");
    expect(prompt).toContain("USER:\nhello");
    expect(prompt).toContain("[thinking]\nstep 1");
    expect(prompt).toContain('[toolCall read] {"path":"a.ts"}');
    expect(prompt).toContain("[image]");
  });

  it("builds ACP prompt blocks including native base64 images from the latest user message", () => {
    const blocks = buildAcpPromptBlocks(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe this" },
              { type: "image", data: "BASE64DATA", mimeType: "image/png" },
            ],
            timestamp: 1,
          },
        ],
      },
      "turn",
    );

    expect(blocks).toEqual([
      { type: "text", text: "describe this\n[image]" },
      { type: "image", data: "BASE64DATA", mimeType: "image/png" },
    ]);
  });

  it("extracts trailing toolResult messages for handoff and handles empty contexts", () => {
    expect(buildLatestUserPrompt({ messages: [] })).toBe("");

    const results = extractTrailingToolResults({
      messages: [
        { role: "user", content: "run read", timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "pi-mcp-1",
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "pi-mcp-2",
          toolName: "bash",
          content: [{ type: "text", text: "fail" }],
          isError: true,
          timestamp: 3,
        },
      ],
    });

    expect(results).toEqual([
      {
        toolCallId: "pi-mcp-1",
        toolName: "read",
        text: "ok",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
      {
        toolCallId: "pi-mcp-2",
        toolName: "bash",
        text: "fail",
        content: [{ type: "text", text: "fail" }],
        isError: true,
      },
    ]);
  });

  it("extracts system prompt and tools from pi 1.x TranscriptContext system messages", () => {
    const prompt = buildFlatPrompt({
      messages: [
        {
          role: "system",
          content: "You are pi.",
          toolsAdded: [{ name: "bash", description: "Run shell", parameters: Type.Object({}) }],
          timestamp: 1,
        },
        { role: "user", content: "hi", timestamp: 2 },
      ],
    });

    expect(prompt).toContain("SYSTEM:\nYou are pi.");
    expect(prompt).toContain("mcp_pi-tools_bash");
    expect(prompt).toContain("USER:\nhi");
  });
});

describe("pi-context history hashing", () => {
  it("is deterministic across repeated calls", () => {
    const first = computeHistoryHash(baseHistory());

    expect(computeHistoryHash(baseHistory())).toBe(first);
    expect(computeHistoryHash(baseHistory())).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores ephemeral per-message metadata and tool argument key order", () => {
    const baseHash = computeHistoryHash(baseHistory());
    const assistant = assistantMessage(BASE_ASSISTANT);

    const noisyAssistant: AssistantMessage = {
      ...assistant,
      content: [
        { type: "thinking", thinking: BASE_ASSISTANT.thinking, thinkingSignature: "think-sig-b" },
        { type: "text", text: BASE_ASSISTANT.text, textSignature: "text-sig-b" },
        {
          type: "toolCall",
          id: BASE_ASSISTANT.callId,
          name: BASE_ASSISTANT.callName,
          arguments: { options: { offset: 0, limit: 10 }, path: "a.ts" },
          thoughtSignature: "thought-sig-b",
        },
      ],
      timestamp: 9_999_999,
      durationMs: 4_321,
      usage: usageOf(999, 1.25),
      responseId: "resp-2",
      responseModel: "gemini-other",
      stopReason: "stop",
      errorMessage: "transient failure",
    };

    const noisyResult: ToolResultMessage = {
      ...toolResultMessage(BASE_TOOL_RESULT),
      timestamp: 42,
      details: { lines: 3 },
      usage: usageOf(7, 0.5),
      nestedCalls: { calls: [{ id: "n-1", name: "bash", status: "ok" }], complete: true },
    };

    const noisyHistory: Message[] = [
      userMessage({ ...BASE_USER, timestamp: 777 }),
      noisyAssistant,
      noisyResult,
    ];

    expect(computeHistoryHash(noisyHistory)).toBe(baseHash);
    expect(historyHashOfPrefix(noisyHistory, 2)).toBe(historyHashOfPrefix(baseHistory(), 2));
  });

  it("normalizes string and single-text-block user content identically", () => {
    const asString: Message[] = [{ role: "user", content: "hi", timestamp: 1 }];

    const asBlocks: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 2 },
    ];

    const changed: Message[] = [{ role: "user", content: "bye", timestamp: 1 }];

    expect(computeHistoryHash(asString)).toBe(computeHistoryHash(asBlocks));
    expect(computeHistoryHash(changed)).not.toBe(computeHistoryHash(asString));
  });

  it("changes when semantic content changes even though the message count is identical", () => {
    const baseHash = computeHistoryHash(baseHistory());
    const assistant = assistantMessage(BASE_ASSISTANT);
    const result = toolResultMessage(BASE_TOOL_RESULT);
    const user = userMessage(BASE_USER);

    const variants: readonly (readonly [string, readonly Message[]])[] = [
      ["user text", [userMessage({ ...BASE_USER, text: "hullo" }), assistant, result]],
      ["image data", [userMessage({ ...BASE_USER, imageData: "BBBB" }), assistant, result]],
      [
        "image mimeType",
        [userMessage({ ...BASE_USER, imageMimeType: "image/jpeg" }), assistant, result],
      ],
      ["assistant text", [user, assistantMessage({ ...BASE_ASSISTANT, text: "other" }), result]],
      [
        "assistant thinking",
        [user, assistantMessage({ ...BASE_ASSISTANT, thinking: "other plan" }), result],
      ],
      ["toolCall id", [user, assistantMessage({ ...BASE_ASSISTANT, callId: "tc-2" }), result]],
      ["toolCall name", [user, assistantMessage({ ...BASE_ASSISTANT, callName: "write" }), result]],
      [
        "toolCall arguments",
        [
          user,
          assistantMessage({
            ...BASE_ASSISTANT,
            callArguments: { path: "a.ts", options: { limit: 11, offset: 0 } },
          }),
          result,
        ],
      ],
      [
        "toolResult content",
        [user, assistant, toolResultMessage({ ...BASE_TOOL_RESULT, text: "changed" })],
      ],
      [
        "toolResult isError",
        [user, assistant, toolResultMessage({ ...BASE_TOOL_RESULT, isError: true })],
      ],
      [
        "toolResult toolCallId",
        [user, assistant, toolResultMessage({ ...BASE_TOOL_RESULT, toolCallId: "tc-9" })],
      ],
    ];

    for (const [label, history] of variants) {
      expect(history.length, label).toBe(baseHistory().length);
      expect(computeHistoryHash(history), label).not.toBe(baseHash);
    }
  });

  it("hashes prefixes within bounds and rejects out-of-range prefix lengths", () => {
    const history = baseHistory();

    for (let n = 0; n <= history.length; n++) {
      expect(historyHashOfPrefix(history, n)).toBe(computeHistoryHash(history.slice(0, n)));
    }

    expect(historyHashOfPrefix(history, -1)).toBeUndefined();
    expect(historyHashOfPrefix(history, history.length + 1)).toBeUndefined();
  });
});

describe("pi-context handoff result limits", () => {
  it("measures UTF-8 bytes of text and image tool result blocks", () => {
    expect(measureToolResultBytes(textResult("h\u00e9llo"))).toBe(6);
    expect(measureToolResultBytes(textResult("\ud83d\ude00"))).toBe(4);

    expect(
      measureToolResultBytes({
        ...textResult("ab"),
        content: [
          { type: "text", text: "ab" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      }),
    ).toBe(2 + 4 + 9);
  });

  it("flags tool results only when their combined bytes exceed the handoff limit", () => {
    const half = MAX_HANDOFF_RESULT_BYTES / 2;

    expect(exceedsHandoffResultLimit([])).toBe(false);
    expect(exceedsHandoffResultLimit([textResult("a".repeat(MAX_HANDOFF_RESULT_BYTES))])).toBe(
      false,
    );
    expect(exceedsHandoffResultLimit([textResult("a".repeat(MAX_HANDOFF_RESULT_BYTES + 1))])).toBe(
      true,
    );
    expect(
      exceedsHandoffResultLimit([textResult("a".repeat(half)), textResult("b".repeat(half))]),
    ).toBe(false);
    expect(
      exceedsHandoffResultLimit([textResult("a".repeat(half)), textResult("b".repeat(half + 1))]),
    ).toBe(true);
    expect(exceedsHandoffResultLimit([textResult("\ud83d\ude00".repeat(40_000))])).toBe(true);
    expect(exceedsHandoffResultLimit([textResult("abcd")], 3)).toBe(true);
  });
});

describe("pi-context spawn replay", () => {
  it("sends a conversation that fits one prompt unframed", () => {
    const prompts = buildSpawnPrompts({
      systemPrompt: "Be concise.",
      messages: [
        { role: "user", content: "first", timestamp: 1 },
        agyAssistant("reply"),
        { role: "user", content: "second", timestamp: 3 },
      ],
    });

    expect(prompts).toHaveLength(1);
    const text = promptText(prompts[0] ?? []);

    expect(text).not.toContain("[pi context part");
    expect(text).toContain("SYSTEM:\nBe concise.");
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("reply"));
    expect(text.endsWith("USER:\nsecond")).toBe(true);
  });

  it("replays every history message, in order, across framed parts", () => {
    const history = longConversation(60, 5_000);
    const live: Message = { role: "user", content: "LIVE-REQUEST", timestamp: 999 };

    const prompts = buildSpawnPrompts({
      systemPrompt: "SYSTEM-RULES",
      messages: [...history, live],
    });

    const bodies = expectFramedParts(prompts);
    const all = bodies.join("\n\n");

    // Instructions ride with the request, not at the start of the staged history.
    expect(bodies[0]).not.toContain("SYSTEM-RULES");
    expect(bodies[bodies.length - 1]?.startsWith("SYSTEM:\nSYSTEM-RULES")).toBe(true);
    expect(bodies[bodies.length - 1]?.endsWith("USER:\nLIVE-REQUEST")).toBe(true);

    let cursor = -1;

    for (let i = 0; i < 60; i++) {
      const n = String(i).padStart(4, "0");

      for (const token of [`ASK-${n} `, `ANSWER-${n} `]) {
        expect(countOccurrences(all, token), token).toBe(1);
        const at = all.indexOf(token);

        expect(at, token).toBeGreaterThan(cursor);
        cursor = at;
      }
    }
  });

  it("splits an oversized history message across parts without truncating it", () => {
    for (const withHeader of [false, true]) {
      const context = oversizedToolResultContext(withHeader);

      const prompts = buildSpawnPrompts({
        ...context,
        messages: [...context.messages, { role: "user", content: "LIVE", timestamp: 9 }],
      });

      const all = expectFramedParts(prompts).join("");

      expect(countOccurrences(all, "😀")).toBe(50_000);
      expect(all.endsWith("USER:\nLIVE")).toBe(true);
    }
  });

  it("keeps the end of an oversized live message in the final part", () => {
    const live: Message = {
      role: "user",
      content: `LIVE-START ${"😀".repeat(70_000)} LIVE-END`,
      timestamp: 2,
    };

    const prompts = buildSpawnPrompts({
      messages: [{ role: "user", content: "EARLIER", timestamp: 1 }, agyAssistant("REPLY"), live],
    });

    const bodies = expectFramedParts(prompts);
    const finalBody = bodies[bodies.length - 1] ?? "";

    expect(finalBody.endsWith("LIVE-END")).toBe(true);
    expect(bodies.slice(0, -1).join("")).toContain("LIVE-START");
    expect(countOccurrences(bodies.join(""), "😀")).toBe(70_000);
  });

  it("keeps tool routing in the final part when the instructions are staged", () => {
    const prompts = buildSpawnPrompts({
      systemPrompt: "s".repeat(250_000),
      tools: [{ name: "read", description: "Read file", parameters: Type.Object({}) }],
      messages: [...longConversation(10, 5_000), { role: "user", content: "GO", timestamp: 1 }],
    });

    const bodies = expectFramedParts(prompts);
    const finalBody = bodies[bodies.length - 1] ?? "";

    expect(bodies[0]?.startsWith("SYSTEM:\n")).toBe(true);
    expect(finalBody.startsWith("TOOL ROUTING:\nAlways use the pi-tools MCP tools")).toBe(true);
    expect(finalBody.endsWith("USER:\nGO")).toBe(true);
  });

  it("estimates the replayed conversation at about four characters per token", () => {
    const small = estimateReplayTokens({
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
    });

    const large = estimateReplayTokens({
      systemPrompt: "SYSTEM-RULES",
      messages: longConversation(50, 4_000),
    });

    expect(small).toBeLessThan(10);
    // 100 messages of ~4 KB each.
    expect(large).toBeGreaterThan(100_000);
    expect(large).toBeLessThan(105_000);
  });

  it("keeps every part under agy's single-input limit", () => {
    const prompts = buildSpawnPrompts({
      systemPrompt: "s".repeat(250_000),
      messages: [...longConversation(30, 9_000), { role: "user", content: "GO", timestamp: 1 }],
    });

    for (const prompt of prompts) {
      expect(utf8Length(promptText(prompt))).toBeLessThanOrEqual(AGY_SINGLE_INPUT_LIMIT_BYTES);
    }

    expect(countOccurrences(expectFramedParts(prompts).join(""), "s")).toBeGreaterThanOrEqual(
      250_000,
    );
  });
});

describe("pi-context warm turn prompt", () => {
  const acked: Message[] = [{ role: "user", content: "start", timestamp: 1 }, agyAssistant("done")];

  it("sends a single new user message as plain text", () => {
    const messages = [...acked, { role: "user" as const, content: "next step", timestamp: 3 }];

    expect(buildTurnPrompt({ messages }, acked.length)).toBe("next step");
  });

  it("skips agy's own interrupted answer and sends only the new message", () => {
    const messages: Message[] = [
      ...acked,
      { role: "user", content: "long task", timestamp: 3 },
      agyAssistant("partial answ", "aborted"),
      { role: "user", content: "actually stop", timestamp: 5 },
    ];

    expect(buildTurnPrompt({ messages }, 3)).toBe("actually stop");
  });

  it("includes assistant messages from other pi providers after a model switch", () => {
    const claude: AssistantMessage = {
      ...agyAssistant("CLAUDE-SAID"),
      api: "pi-claude-cli",
      provider: "pi-claude-cli",
      model: "claude-opus-5-5",
    };

    const messages: Message[] = [
      ...acked,
      { role: "user", content: "ask claude", timestamp: 3 },
      claude,
      { role: "user", content: "back to gemini", timestamp: 5 },
    ];

    const prompt = buildTurnPrompt({ messages }, acked.length);

    expect(prompt).toBe("USER:\nask claude\n\nASSISTANT:\nCLAUDE-SAID\n\nUSER:\nback to gemini");
  });

  it("labels tool results whose held calls were cancelled", () => {
    const messages: Message[] = [
      ...acked,
      toolResultMessage({ ...BASE_TOOL_RESULT, text: "RESULT-TEXT" }),
      { role: "user", content: "and then?", timestamp: 4 },
    ];

    const prompt = buildTurnPrompt({ messages }, acked.length);

    expect(prompt).toContain("RESULT-TEXT");
    expect(prompt.endsWith("USER:\nand then?")).toBe(true);
  });

  it("asks agy to continue when pi retries a request agy already has", () => {
    expect(buildTurnPrompt({ messages: acked }, acked.length)).toMatch(
      /Continue from where you left off/,
    );
  });

  it("puts the tool update delta before the new input", () => {
    const messages = [...acked, { role: "user" as const, content: "go", timestamp: 3 }];

    expect(buildTurnPrompt({ messages }, acked.length, "<harness_tool_update/>")).toBe(
      "<harness_tool_update/>\n\ngo",
    );
  });
});

describe("pi-context handoff input", () => {
  const toolUse = assistantMessage(BASE_ASSISTANT);
  const result = toolResultMessage(BASE_TOOL_RESULT);

  it("returns the trailing tool results with no steering", () => {
    const input = extractHandoffInput({ messages: [userMessage(BASE_USER), toolUse, result] });

    expect(input.results.map((r) => r.toolCallId)).toEqual(["tc-1"]);
    expect(input.steeringText).toBe("");
    expect(input.steeringHasImages).toBe(false);
  });

  it("carries user messages queued after the tool results as steering", () => {
    const input = extractHandoffInput({
      messages: [
        userMessage(BASE_USER),
        toolUse,
        result,
        { role: "user", content: "use the other file", timestamp: 4 },
        { role: "user", content: "and hurry", timestamp: 5 },
      ],
    });

    expect(input.results.map((r) => r.toolCallId)).toEqual(["tc-1"]);
    expect(input.steeringText).toMatch(
      /^\[The user sent the following message while you were working/,
    );
    expect(input.steeringText).toContain("USER:\nuse the other file\n\nUSER:\nand hurry");
    expect(input.steeringHasImages).toBe(false);
  });

  it("flags steering that carries images", () => {
    const input = extractHandoffInput({
      messages: [userMessage(BASE_USER), toolUse, result, userMessage(BASE_USER)],
    });

    expect(input.results).toHaveLength(1);
    expect(input.steeringHasImages).toBe(true);
  });

  it("returns no results for a plain new user turn", () => {
    const input = extractHandoffInput({
      messages: [
        { role: "user", content: "a", timestamp: 1 },
        agyAssistant("b"),
        { role: "user", content: "c", timestamp: 3 },
      ],
    });

    expect(input.results).toEqual([]);
    expect(input.steeringText).toBe("");
  });
});

describe("pi-context agy slash command neutralization", () => {
  it("neutralizes standalone agy built-in slash commands without corrupting paths", () => {
    expect(
      neutralizeAgySlashCommands(
        "/compact mid-line /boost and (`/plan`, '/grill-me', \"/goal\", `/swarm`)",
      ),
    ).toBe(
      "/\u200bcompact mid-line /\u200bboost and (`/\u200bplan`, '/\u200bgrill-me', \"/\u200bgoal\", `/\u200bswarm`)",
    );

    // Paths, hyphenated words, and non-agy slash commands stay untouched.
    const untouched = "foo/compact /plan/notes.md /compact-mode /subagents /unknown";

    expect(neutralizeAgySlashCommands(untouched)).toBe(untouched);
  });

  it("neutralizes outgoing ACP text blocks across spawn, prelude, and turn prompts", () => {
    const context: PiInputContext = {
      systemPrompt: "Mention /boost in system instructions.",
      messages: [
        { role: "user", content: "zmx send dev /compact", timestamp: 1 },
        {
          role: "user",
          content: "why does /compact keep appearing?",
          timestamp: 2,
        },
      ],
    };

    const turnBlocks = buildAcpPromptBlocks(context, "turn");
    const spawnBlocks = buildAcpPromptBlocks(context, "spawn");
    const spawnPrompts = buildSpawnPrompts(context);

    expect(turnBlocks).toEqual([{ type: "text", text: "why does /\u200bcompact keep appearing?" }]);

    for (const block of [...spawnBlocks, ...spawnPrompts.flat()]) {
      if (block.type !== "text") continue;
      expect(block.text).not.toContain("/compact");
      expect(block.text).not.toContain("/boost");
      expect(block.text).toContain("/\u200bcompact");
      expect(block.text).toContain("/\u200bboost");
    }

    // Prelude chunks must also neutralize slash commands in oversized system prompts.
    const preludeContext: PiInputContext = {
      systemPrompt: `${"x".repeat(REPLAY_BUDGET_BYTES)} /boost`,
      messages: [{ role: "user", content: "run /compact", timestamp: 3 }],
    };

    const preludePrompts = buildSpawnPrompts(preludeContext);

    expect(preludePrompts.length).toBeGreaterThan(1);

    for (const block of preludePrompts.flat()) {
      if (block.type !== "text") continue;
      expect(block.text).not.toContain("/compact");
      expect(block.text).not.toContain("/boost");
    }
  });
});
