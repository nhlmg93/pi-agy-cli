import { setTimeout as sleep } from "node:timers/promises";
import type { Tool } from "@earendil-works/pi-ai";
import { Effect, Schema } from "effect";
import { Type } from "typebox";
import { describe, expect, it } from "vite-plus/test";
import {
  startLoopbackMcpServer,
  type HeldToolCall,
  type LoopbackMcpServer,
} from "../src/mcp-inband.ts";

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

const ToolCallReplySchema = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
      isError: Schema.Boolean,
    }),
  }),
);

const ToolsListReplySchema = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  }),
);

const InitializeReplySchema = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({ protocolVersion: Schema.String }),
  }),
);

const decodeToolCallReply = Schema.decodeUnknownSync(ToolCallReplySchema);
const decodeToolsListReply = Schema.decodeUnknownSync(ToolsListReplySchema);
const decodeInitializeReply = Schema.decodeUnknownSync(InitializeReplySchema);

interface HttpReply {
  readonly status: number;
  readonly body: string;
}

interface ToolCallReply {
  readonly text: string;
  readonly isError: boolean;
}

function runWithMcp(
  tools: readonly Tool[],
  body: (mcp: LoopbackMcpServer) => Promise<void>,
): Promise<void> {
  return Effect.runPromise(
    Effect.scoped(
      startLoopbackMcpServer(tools).pipe(Effect.flatMap((mcp) => Effect.promise(() => body(mcp)))),
    ),
  );
}

function authHeaderOf(mcp: LoopbackMcpServer): string {
  return mcp.mcpServerConfig.headers.find((h) => h.name === "Authorization")?.value ?? "";
}

async function postRpc(
  mcp: LoopbackMcpServer,
  payload: string,
  authorization?: string,
): Promise<HttpReply> {
  const headers = new Headers({ "content-type": "application/json" });

  if (authorization !== undefined) headers.set("authorization", authorization);
  const res = await fetch(mcp.url, { method: "POST", headers, body: payload });

  return { status: res.status, body: await res.text() };
}

function rpcPayload(id: number, method: string, params: Schema.JsonObject): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

async function callTool(
  mcp: LoopbackMcpServer,
  id: number,
  name: string,
  args: Schema.JsonObject,
): Promise<ToolCallReply> {
  const reply = await postRpc(
    mcp,
    rpcPayload(id, "tools/call", { name, arguments: args }),
    authHeaderOf(mcp),
  );

  expect(reply.status).toBe(200);
  const decoded = decodeToolCallReply(reply.body);

  return {
    text: decoded.result.content.map((block) => block.text).join(""),
    isError: decoded.result.isError,
  };
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;

  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

describe("mcp-inband loopback server", () => {
  it("requires the bearer secret and serves initialize and tools/list", async () => {
    await runWithMcp([READ_TOOL, BASH_TOOL], async (mcp) => {
      const initialize = rpcPayload(1, "initialize", {});
      const missing = await postRpc(mcp, initialize);
      const wrong = await postRpc(mcp, initialize, "Bearer not-the-secret");

      expect(missing.status).toBe(401);
      expect(wrong.status).toBe(401);

      const init = await postRpc(mcp, initialize, authHeaderOf(mcp));

      expect(init.status).toBe(200);
      expect(decodeInitializeReply(init.body).result.protocolVersion).toBe("2025-03-26");

      const list = await postRpc(mcp, rpcPayload(2, "tools/list", {}), authHeaderOf(mcp));

      expect(list.status).toBe(200);

      const names = decodeToolsListReply(list.body).result.tools.map((tool) => tool.name);

      expect(names).toEqual(expect.arrayContaining(["read", "bash"]));
    });
  });

  it("strips agy's toolSummary from held tool call arguments", async () => {
    await runWithMcp([READ_TOOL, BASH_TOOL], async (mcp) => {
      const delivered: HeldToolCall[] = [];

      mcp.setOnToolCall((call) => {
        delivered.push(call);
      });

      const reply = callTool(mcp, 1, "read", { path: "README.md", toolSummary: "Read it" });
      await waitUntil(() => delivered.length === 1, "tools/call delivery");

      expect(delivered[0]?.name).toBe("read");
      expect(delivered[0]?.arguments).toEqual({ path: "README.md" });

      mcp.resolveToolCall(delivered[0]?.id ?? "", "FILE");

      expect(await reply).toEqual({ text: "FILE", isError: false });
    });
  });

  it("buffers tool calls that arrive after the episode detached and drains them on re-attach", async () => {
    await runWithMcp([READ_TOOL, BASH_TOOL], async (mcp) => {
      const firstBatch: HeldToolCall[] = [];

      mcp.setOnToolCall((call) => {
        firstBatch.push(call);
      });

      const http1 = callTool(mcp, 1, "read", { path: "README.md" });
      await waitUntil(() => firstBatch.length === 1, "first tools/call");
      // Mirrors `flushToolCalls()` detaching the episode callback.
      mcp.setOnToolCall(undefined);
      await sleep(35);

      const http2 = callTool(mcp, 2, "bash", { command: "ls" });
      await waitUntil(() => mcp.hasBufferedToolCalls(), "buffered second tools/call");

      const race = await Promise.race([
        http2.then(() => "settled"),
        sleep(50).then(() => "pending"),
      ]);

      expect(race).toBe("pending");
      expect(mcp.hasBufferedToolCalls()).toBe(true);
      expect(mcp.hasPendingToolCalls()).toBe(true);

      const secondBatch: HeldToolCall[] = [];

      mcp.setOnToolCall((call) => {
        secondBatch.push(call);
      });

      expect(secondBatch.map((call) => call.name)).toEqual(["bash"]);
      expect(mcp.hasBufferedToolCalls()).toBe(false);

      const call1 = firstBatch[0];
      const call2 = secondBatch[0];

      expect(call1).toBeDefined();
      expect(call2).toBeDefined();
      expect(mcp.resolveToolCall(call1?.id ?? "", "RES-1")).toBe(true);
      expect(mcp.resolveToolCall(call2?.id ?? "", "RES-2")).toBe(true);
      expect(await http1).toEqual({ text: "RES-1", isError: false });
      expect(await http2).toEqual({ text: "RES-2", isError: false });
      expect(mcp.hasPendingToolCalls()).toBe(false);
    });
  });

  it("answers a buffered tool call with a session-closed error on close()", async () => {
    await runWithMcp([READ_TOOL, BASH_TOOL], async (mcp) => {
      const pending = callTool(mcp, 1, "read", { path: "README.md" });
      await waitUntil(() => mcp.hasBufferedToolCalls(), "buffered tools/call");
      await mcp.close();

      expect(await pending).toEqual({ text: "Session closed.", isError: true });
      expect(mcp.hasBufferedToolCalls()).toBe(false);
    });
  });
});
