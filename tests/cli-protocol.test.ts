import { describe, expect, it } from "vite-plus/test";
import {
  encodeJsonRpcNotification,
  encodeJsonRpcRequest,
  encodeJsonRpcResponse,
  extractAcpContextUsage,
  extractAcpUsage,
  parseAcpLine,
  selectPermissionOptionId,
} from "../src/cli-protocol.ts";
import { PI_MCP_SERVER_NAME, PI_MCP_TOOL_PREFIX } from "../src/tool-mapping.ts";

describe("cli-protocol", () => {
  it("parses valid JSON-RPC object lines and ignores empty, non-object, or malformed lines", () => {
    expect(parseAcpLine("")).toBeNull();
    expect(parseAcpLine("   ")).toBeNull();
    expect(parseAcpLine("[debug] not json")).toBeNull();
    expect(parseAcpLine("{malformed")).toBeNull();
    expect(parseAcpLine("[1,2,3]")).toBeNull();
    expect(parseAcpLine('{"jsonrpc":"2.0","id":1,"result":{}}\n')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
  });

  it("encodes JSON-RPC requests, responses, and notifications as NDJSON", () => {
    const req = encodeJsonRpcRequest(1, "initialize", { protocolVersion: 1 });
    expect(req.endsWith("\n")).toBe(true);
    expect(JSON.parse(req)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });

    const res = encodeJsonRpcResponse("p1", { outcome: { outcome: "selected", optionId: "deny" } });
    expect(JSON.parse(res)).toEqual({
      jsonrpc: "2.0",
      id: "p1",
      result: { outcome: { outcome: "selected", optionId: "deny" } },
    });

    const notif = encodeJsonRpcNotification("session/cancel", { sessionId: "s1" });
    expect(JSON.parse(notif)).toEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "s1" },
    });

    expect(JSON.parse(encodeJsonRpcRequest(2, "ping"))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "ping",
    });
    expect(JSON.parse(encodeJsonRpcNotification("ready"))).toEqual({
      jsonrpc: "2.0",
      method: "ready",
    });
  });

  it("allows pi-tools MCP calls and denies native agy built-in tools", () => {
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ];

    expect(
      selectPermissionOptionId({
        toolCall: { name: `${PI_MCP_TOOL_PREFIX}read` },
        options,
      }),
    ).toBe("allow");

    expect(
      selectPermissionOptionId({
        toolCall: { name: "run_command" },
        options,
      }),
    ).toBe("deny");

    expect(
      selectPermissionOptionId(
        { toolCall: { name: `${PI_MCP_TOOL_PREFIX}read` }, options },
        { sessionReady: false, hasActivePrompt: true },
      ),
    ).toBeUndefined();

    expect(
      selectPermissionOptionId(
        { toolCall: { name: `${PI_MCP_TOOL_PREFIX}read` }, options },
        { sessionReady: true, hasActivePrompt: false },
      ),
    ).toBe("deny");

    expect(
      selectPermissionOptionId(
        {
          toolCall: {
            mcpServerName: PI_MCP_SERVER_NAME,
            mcpToolName: "read",
            _meta: { mcpServerName: PI_MCP_SERVER_NAME, mcpToolName: "read" },
          },
          options,
        },
        { sessionReady: true, hasActivePrompt: true, allowedToolNames: new Set(["read"]) },
      ),
    ).toBe("allow");

    expect(
      selectPermissionOptionId(
        {
          toolCall: {
            mcpServerName: "other-server",
            mcpToolName: "read",
          },
          options,
        },
        { sessionReady: true, hasActivePrompt: true },
      ),
    ).toBe("deny");

    expect(
      selectPermissionOptionId(
        {
          toolCall: {
            name: `${PI_MCP_TOOL_PREFIX}read`,
            _meta: { mcpServerName: "other-server", mcpToolName: "read" },
          },
          options,
        },
        { sessionReady: true, hasActivePrompt: true },
      ),
    ).toBe("deny");

    expect(
      selectPermissionOptionId(
        {
          toolCall: {
            name: `${PI_MCP_TOOL_PREFIX}read`,
            mcpServerName: PI_MCP_SERVER_NAME,
            mcpToolName: "write",
          },
          options,
        },
        { sessionReady: true, hasActivePrompt: true },
      ),
    ).toBe("deny");
  });

  it("extracts ACP context usage updates safely", () => {
    expect(extractAcpContextUsage({ sessionUpdate: "agent_message_chunk" })).toBeUndefined();
    expect(extractAcpContextUsage({ sessionUpdate: "usage_update", used: 10 })).toBeUndefined();
    expect(
      extractAcpContextUsage({ sessionUpdate: "usage_update", used: 120, size: 200_000 }),
    ).toEqual({ used: 120, size: 200_000 });
  });

  it("extracts ACP usage objects safely", () => {
    expect(extractAcpUsage(undefined)).toBeUndefined();
    expect(extractAcpUsage([1, 2])).toBeUndefined();
    expect(
      extractAcpUsage({
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 50,
        thoughtTokens: 10,
        totalTokens: 120,
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedReadTokens: 50,
      cachedWriteTokens: 0,
      thoughtTokens: 10,
      totalTokens: 120,
    });
  });
});
