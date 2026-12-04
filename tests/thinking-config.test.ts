import { describe, expect, it } from "vite-plus/test";
import { resolveAgyModelId } from "../src/thinking-config.ts";

describe("thinking-config", () => {
  it("returns model.id when thinkingLevelMap is absent", () => {
    expect(resolveAgyModelId({ id: "solo-model" }, "high")).toBe("solo-model");
    expect(resolveAgyModelId({ id: "solo-model" }, undefined)).toBe("solo-model");
  });

  it("resolves and clamps pi ThinkingLevel values to agy model variants", () => {
    const family = {
      id: "gemini-4-neon",
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "gemini-4-neon-low",
        medium: "gemini-4-neon-medium",
        high: "gemini-4-neon-high",
        xhigh: "gemini-4-neon-xhigh",
        max: null,
      },
    };

    expect(resolveAgyModelId(family, undefined)).toBe("gemini-4-neon-low");
    expect(resolveAgyModelId(family, "minimal")).toBe("gemini-4-neon-low");
    expect(resolveAgyModelId(family, "low")).toBe("gemini-4-neon-low");
    expect(resolveAgyModelId(family, "medium")).toBe("gemini-4-neon-medium");
    expect(resolveAgyModelId(family, "high")).toBe("gemini-4-neon-high");
    expect(resolveAgyModelId(family, "xhigh")).toBe("gemini-4-neon-xhigh");
    expect(resolveAgyModelId(family, "max")).toBe("gemini-4-neon-xhigh");
  });
});
