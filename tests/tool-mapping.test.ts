import { Type } from "typebox";
import { describe, expect, it } from "vite-plus/test";
import {
  buildCompactedToolInstructions,
  compactMcpToolDefinition,
  diffToolSnapshots,
  fromAgyMcpToolName,
  isPiMcpToolName,
  PI_CALL_TOOL_NAME,
  PI_MCP_TOOL_PREFIX,
  sanitizeToolArguments,
  snapshotToolDigests,
  toAgyMcpToolName,
} from "../src/tool-mapping.ts";

describe("tool-mapping", () => {
  it("converts pi tool names to and from agy MCP names", () => {
    expect(toAgyMcpToolName("read")).toBe(`${PI_MCP_TOOL_PREFIX}read`);
    expect(fromAgyMcpToolName(`${PI_MCP_TOOL_PREFIX}read`)).toBe("read");
    expect(fromAgyMcpToolName("run_command")).toBe("run_command");
    expect(isPiMcpToolName(`${PI_MCP_TOOL_PREFIX}bash`)).toBe(true);
    expect(isPiMcpToolName("run_command")).toBe(false);
  });

  it("strips agy-injected toolSummary unless explicitly declared in tool schema", () => {
    expect(sanitizeToolArguments(null)).toEqual({});
    expect(
      sanitizeToolArguments({ path: "a.ts", toolSummary: "Read a.ts" }, new Set(["path"])),
    ).toEqual({ path: "a.ts" });
    expect(
      sanitizeToolArguments(
        { path: "a.ts", toolSummary: "keep me" },
        new Set(["path", "toolSummary"]),
      ),
    ).toEqual({ path: "a.ts", toolSummary: "keep me" });
    expect(
      sanitizeToolArguments({ items: ["a", { nested: true }], meta: { ok: 1 } }, new Set()),
    ).toEqual({ items: ["a", { nested: true }], meta: { ok: 1 } });
  });

  it("compacts oversized MCP tool definitions in two passes and emits instructions", () => {
    const smallTool = {
      name: "read",
      description: "Read file",
      parameters: Type.Object({ path: Type.String() }),
    };

    const mediumTool = {
      name: "search",
      description: "S".repeat(1300),
      parameters: Type.Object({
        query: Type.String({ description: "Q".repeat(120) }),
      }),
    };

    const hugeProps = Object.fromEntries(
      Array.from({ length: 20 }, (_item, index) => [
        `parameter_${index}`,
        Type.String({ description: "P".repeat(120) }),
      ]),
    );

    const hugeTool = {
      name: "huge",
      description: "D".repeat(400),
      parameters: Type.Object(hugeProps),
    };

    expect(compactMcpToolDefinition(smallTool).compacted).toBe(false);
    const medium = compactMcpToolDefinition(mediumTool);
    expect(medium.compacted).toBe(true);
    expect(medium.entry.description.endsWith("...")).toBe(true);

    const huge = compactMcpToolDefinition(hugeTool);
    expect(huge.compacted).toBe(true);
    expect(huge.entry.description).toContain("harness_tool_instructions");

    expect(buildCompactedToolInstructions([smallTool])).toBe("");
    const instructions = buildCompactedToolInstructions([smallTool, hugeTool]);
    expect(instructions).toContain("<harness_tool_instructions>");
    expect(instructions).toContain(`${PI_MCP_TOOL_PREFIX}huge`);
  });

  it("diffs tool snapshots for added, updated, unchanged, and disabled tools", () => {
    const readTool = {
      name: "read",
      description: "Read file",
      parameters: Type.Object({ path: Type.String() }),
    };

    const bashTool = {
      name: "bash",
      description: "Run bash",
      parameters: Type.Object({ command: Type.String() }),
    };

    const snapshot = snapshotToolDigests([readTool, bashTool]);
    expect(diffToolSnapshots(snapshot, [readTool, bashTool])).toBe("");

    const delta = diffToolSnapshots(snapshot, [
      { ...readTool, description: "Read file v2" },
      { name: "grep", description: "Search", parameters: Type.Object({}) },
    ]);

    expect(delta).toContain("<harness_tool_update>");
    expect(delta).toContain("- updated read:");
    expect(delta).toContain(`- added grep (invoke via ${PI_MCP_TOOL_PREFIX}${PI_CALL_TOOL_NAME}`);
    expect(delta).toContain("- disabled bash");
  });
});
