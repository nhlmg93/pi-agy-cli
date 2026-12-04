import { describe, expect, it } from "vite-plus/test";
import { buildAgyArgs, buildAgyEnv } from "../src/agy-cli.ts";

describe("agy-cli", () => {
  it("builds ACP launch args without default customizations", () => {
    const args = buildAgyArgs({
      binary: "agy",
      model: "gemini-4-neon",
      agyModelId: "gemini-4-neon-high",
      cwd: "/tmp/work",
    });

    expect(args).toEqual(["acp", "--include-default-customizations=false"]);
  });

  it("appends optional --app-data-dir when provided", () => {
    const args = buildAgyArgs({
      binary: "agy",
      model: "gemini-4-neon",
      agyModelId: "gemini-4-neon-high",
      cwd: "/tmp/work",
      appDataDir: "/tmp/agy-ephemeral",
    });

    expect(args).toEqual([
      "acp",
      "--include-default-customizations=false",
      "--app-data-dir",
      "/tmp/agy-ephemeral",
    ]);
  });

  it("clones base environment without mutating it", () => {
    const base: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      FOO: "bar",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_API_KEY: "google-key",
      GEMINI_HOME: "/tmp/gemini-home",
      ELECTRON_RUN_AS_NODE: "1",
      CHROME_CRASHPAD_PIPE_NAME: "crashpad",
    };

    const snapshot = { ...base };
    const env = buildAgyEnv(base);

    expect(env).not.toBe(base);
    expect(base).toEqual(snapshot);
    expect(env).toEqual({
      PATH: "/usr/bin",
      FOO: "bar",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      PYTHONUNBUFFERED: "1",
      AGY_CLI_AUTO_COMPACT_OVERRIDE: "100%",
    });
  });

  it("preserves a caller-provided auto-compact override", () => {
    const env = buildAgyEnv({ PATH: "/usr/bin", AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" });

    expect(env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("80%");
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
    expect(env.PYTHONUNBUFFERED).toBe("1");
  });

  it("strips credential and electron keys", () => {
    const env = buildAgyEnv({
      GEMINI_API_KEY: "a",
      GOOGLE_API_KEY: "b",
      GEMINI_HOME: "c",
      ELECTRON_RUN_AS_NODE: "d",
      CHROME_CRASHPAD_PIPE_NAME: "e",
    });

    for (const key of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GEMINI_HOME",
      "ELECTRON_RUN_AS_NODE",
      "CHROME_CRASHPAD_PIPE_NAME",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });
});
