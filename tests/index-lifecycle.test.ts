import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  normalizeContext,
  type Api,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import registerExtension, { attachSessionResourceCleanup, PROVIDER_ID } from "../index.ts";

const execFileAsync = promisify(execFile);
const STUB_BIN = resolve("tests/e2e/agy-stub.cjs");
const INDEX_URL = pathToFileURL(resolve("index.ts")).href;

const TEST_MODEL: Model<Api> = {
  id: "gemini-4-neon-high",
  name: "Gemini 4 Neon (High)",
  api: PROVIDER_ID,
  provider: PROVIDER_ID,
  baseUrl: PROVIDER_ID,
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

const ENV_KEYS = [
  "PI_AGY_CLI_BIN",
  "XDG_STATE_HOME",
  "AGY_STUB_PID_FILE",
  "AGY_STUB_MCP_URL_FILE",
] as const;

type ExtensionHandlerFn = (...args: any[]) => any;

interface FakePi {
  readonly api: ExtensionAPI;
  readonly handlers: Map<string, ExtensionHandlerFn[]>;
  readonly providers: Map<string, ProviderConfig>;
}

function createFakePi(): FakePi {
  const handlers = new Map<string, ExtensionHandlerFn[]>();
  const providers = new Map<string, ProviderConfig>();

  const registrationSurface: Pick<ExtensionAPI, "on" | "registerProvider" | "registerCommand"> = {
    on(event: string, handler: ExtensionHandlerFn) {
      const list = handlers.get(event) ?? [];

      list.push(handler);
      handlers.set(event, list);

      return () => {
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((candidate) => candidate !== handler),
        );
      };
    },
    registerProvider(name: any, config?: ProviderConfig) {
      if (config) providers.set(name, config);
    },
    registerCommand() {},
  };

  // SAFETY: index.ts only calls on/registerProvider/registerCommand while registering.
  const api = registrationSurface as ExtensionAPI;

  return { api, handlers, providers };
}

async function emit(pi: FakePi, event: string, payload: any): Promise<void> {
  for (const handler of pi.handlers.get(event) ?? []) {
    await handler(payload, {});
  }
}

function emitShutdown(pi: FakePi): Promise<void> {
  return emit(pi, "session_shutdown", { type: "session_shutdown", reason: "quit" });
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

async function runTurn(pi: FakePi, sessionId: string): Promise<string> {
  const streamSimple = pi.providers.get(PROVIDER_ID)?.streamSimple;

  if (!streamSimple) throw new Error("pi-agy-cli did not register streamSimple");

  const events = await collectStream(
    streamSimple(
      TEST_MODEL,
      normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
      { sessionId },
    ),
  );

  const terminal = events[events.length - 1];

  if (terminal?.type !== "done") {
    const detail = terminal?.type === "error" ? terminal.error.errorMessage : terminal?.type;

    throw new Error(`turn did not complete: ${detail ?? "no events"}`);
  }

  return terminal.message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

function readLines(file: string): string[] {
  if (!existsSync(file)) return [];

  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => (line.trim() ? [line.trim()] : []));
}

function readPids(file: string): number[] {
  return readLines(file).map((line) => Number.parseInt(line, 10));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function isListening(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { method: "POST" });

    await response.arrayBuffer();

    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((done) => setTimeout(done, 20));
  }

  return predicate();
}

let workDir = "";
let pidFile = "";
let mcpUrlFile = "";
let savedEnv = new Map<string, string | undefined>();
let pi: FakePi = createFakePi();

beforeEach(() => {
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  workDir = mkdtempSync(join(tmpdir(), "pi-agy-cli-lifecycle-test-"));
  pidFile = join(workDir, "pids.txt");
  mcpUrlFile = join(workDir, "mcp-urls.txt");
  process.env.PI_AGY_CLI_BIN = STUB_BIN;
  process.env.XDG_STATE_HOME = join(workDir, "state");
  process.env.AGY_STUB_PID_FILE = pidFile;
  process.env.AGY_STUB_MCP_URL_FILE = mcpUrlFile;
  pi = createFakePi();
  registerExtension(pi.api);
});

afterEach(async () => {
  await emitShutdown(pi);

  for (const pid of readPids(pidFile)) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }

  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  rmSync(workDir, { recursive: true, force: true });
});

describe("index session_shutdown lifecycle", () => {
  it("is idempotent and concurrency-safe before any turn has loaded the runtime", async () => {
    await Promise.all([emitShutdown(pi), emitShutdown(pi)]);
    await emitShutdown(pi);
    await emitShutdown(pi);

    expect(readPids(pidFile)).toEqual([]);
    expect(await runTurn(pi, "sess-shut-idem")).toBe("PORT-OK");

    const [pid] = readPids(pidFile);

    expect(pid).toBeDefined();
    await Promise.all([emitShutdown(pi), emitShutdown(pi)]);
    expect(await waitFor(() => pid === undefined || !isAlive(pid), 1_500)).toBe(true);
  });

  it("kills parked agy processes and closes the loopback MCP port", async () => {
    expect(await runTurn(pi, "sess-shut-1")).toBe("PORT-OK");

    const [pid] = readPids(pidFile);
    const [mcpUrl] = readLines(mcpUrlFile);

    if (pid === undefined || mcpUrl === undefined) {
      throw new Error("agy stub did not record its pid and MCP url");
    }

    expect(isAlive(pid)).toBe(true);

    const probe = await fetch(mcpUrl, { method: "POST" });

    await probe.arrayBuffer();
    expect(probe.status).toBe(401);

    await emitShutdown(pi);

    expect(await waitFor(() => !isAlive(pid), 1_500)).toBe(true);
    expect(await waitFor(async () => !(await isListening(mcpUrl)), 1_500)).toBe(true);
    await expect(fetch(mcpUrl, { method: "POST" })).rejects.toThrow();
  });

  it("lazily recreates the runtime for a turn after shutdown", async () => {
    expect(await runTurn(pi, "sess-shut-2")).toBe("PORT-OK");
    await emitShutdown(pi);

    expect(await runTurn(pi, "sess-shut-2")).toBe("PORT-OK");

    const pids = readPids(pidFile);

    expect(pids).toHaveLength(2);
    expect(new Set(pids).size).toBe(2);
  });

  it("does not load effect when shutdown runs before any turn", async () => {
    const script = `
      import { registerHooks } from "node:module";
      const resolved = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          resolved.push(specifier);
          return nextResolve(specifier, context);
        },
      });
      const handlers = new Map();
      const pi = {
        on(event, handler) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
          return () => {};
        },
        registerProvider() {},
        registerCommand() {},
      };
      const mod = await import(${JSON.stringify(INDEX_URL)});
      mod.default(pi);
      const shutdownHandlers = handlers.get("session_shutdown") ?? [];
      const emit = async () => {
        for (const handler of shutdownHandlers) await handler({ type: "session_shutdown", reason: "quit" }, {});
      };
      await Promise.all([emit(), emit()]);
      await emit();
      process.stdout.write(JSON.stringify({ resolved, shutdownHandlers: shutdownHandlers.length }));
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: resolve("."), timeout: 20_000 },
    );

    const report = JSON.parse(stdout);
    const resolved: string[] = report.resolved;

    expect(report.shutdownHandlers).toBe(1);
    expect(resolved).toContain("./src/provider-env.ts");
    expect(
      resolved.find((specifier) => specifier === "effect" || specifier.startsWith("effect/")),
    ).toBeUndefined();
  });
});

describe("attachSessionResourceCleanup", () => {
  it("returns the host's unregister function when registration is supported", () => {
    const registered: ((sessionId?: string) => void)[] = [];
    let unregistered = 0;
    const cleanup = (_sessionId?: string): void => {};

    const unregister = attachSessionResourceCleanup(
      {
        registerSessionResourceCleanup: (callback) => {
          registered.push(callback);

          return () => {
            unregistered += 1;
          };
        },
      },
      cleanup,
    );

    expect(registered).toEqual([cleanup]);
    expect(unregister).toBeDefined();
    unregister?.();
    expect(unregistered).toBe(1);
  });

  it("returns undefined when the host has no registration hook", () => {
    expect(attachSessionResourceCleanup({}, () => {})).toBeUndefined();
  });

  it("returns undefined when the host registration hook throws", () => {
    const host = {
      registerSessionResourceCleanup: (): (() => void) => {
        throw new Error("boom");
      },
    };

    expect(() => attachSessionResourceCleanup(host, () => {})).not.toThrow();
    expect(attachSessionResourceCleanup(host, () => {})).toBeUndefined();
  });
});
