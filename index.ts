/**
 * Pi extension entry point for pi-agy-cli.
 *
 * Registers the `pi-agy-cli` provider, which serves pi model calls through
 * the Antigravity CLI (`agy`). pi owns the prompt, tools, and conversation.
 *
 * This file MUST stay free of Effect imports. The provider's Effect runtime
 * is loaded lazily on the first model call.
 */

import * as piAi from "@earendil-works/pi-ai";
import type { Api, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createFileModelCache,
  createModelRefresh,
  loadInitialModels,
  type ProviderModel,
} from "./src/account-models.ts";
import { describeCliAuthStatus, probeCliAuthStatus } from "./src/cli-auth.ts";
import { createEventBridge } from "./src/event-bridge.ts";
import { resolveProviderSettings } from "./src/provider-env.ts";
import type { ProviderRuntime } from "./src/provider-runtime.ts";
import { endStreamWithError } from "./src/terminal-event.ts";

export const PROVIDER_ID = "pi-agy-cli";

export interface SessionResourceCleanupHost {
  readonly registerSessionResourceCleanup?: (cleanup: (sessionId?: string) => void) => () => void;
}

export function attachSessionResourceCleanup(
  host: SessionResourceCleanupHost,
  cleanup: (sessionId?: string) => void,
): (() => void) | undefined {
  const register = host.registerSessionResourceCleanup;

  if (!register) return undefined;

  try {
    return register(cleanup);
  } catch {
    return undefined;
  }
}

const piModel = (model: ProviderModel): Model<Api> => ({
  ...model,
  api: PROVIDER_ID,
  provider: PROVIDER_ID,
  baseUrl: PROVIDER_ID,
});

let runtimePromise: Promise<ProviderRuntime> | undefined;
let pendingShutdown: Promise<void> | undefined;
let unregisterSessionCleanup: (() => void) | undefined;

async function loadRuntime(): Promise<ProviderRuntime> {
  if (!runtimePromise) {
    const created = import("./src/provider-runtime.ts").then((m) =>
      m.createProviderRuntime(resolveProviderSettings()),
    );

    runtimePromise = created;

    void created.catch(() => {
      if (runtimePromise === created) {
        runtimePromise = undefined;
      }
    });
  }

  return runtimePromise;
}

async function shutdownRuntime(): Promise<void> {
  const current = runtimePromise;
  runtimePromise = undefined;

  if (!current) {
    await pendingShutdown;

    return;
  }

  const priorShutdown = pendingShutdown;

  const op = (async () => {
    await priorShutdown;
    const rt = await current.catch(() => undefined);
    await rt?.shutdown();
  })();

  pendingShutdown = op;

  try {
    await op;
  } finally {
    if (pendingShutdown === op) {
      pendingShutdown = undefined;
    }
  }
}

async function retireSessionIfLoaded(sessionKey: string | undefined): Promise<void> {
  const current = runtimePromise;

  if (!current || !sessionKey) return;
  const rt = await current.catch(() => undefined);
  await rt?.retireSession(sessionKey);
}

function getSessionKey(ctx: ExtensionContext): string {
  return ctx.sessionManager?.getSessionId?.() || "default";
}

function failStream(
  piStream: AssistantMessageEventStream,
  model: Model<Api>,
  cause: unknown,
): void {
  const reason = cause instanceof Error ? cause.message : String(cause);
  endStreamWithError(
    piStream,
    createEventBridge(piStream, model).getOutput(),
    "error",
    `pi-agy-cli could not start its provider runtime: ${reason}`,
  );
}

export default function (pi: ExtensionAPI): void {
  const probe = () => import("./src/model-probe.ts");
  const modelCache = createFileModelCache();

  const refreshModels = createModelRefresh(
    {
      models: async (signal) => (await probe()).probeAccountModels(signal),
    },
    modelCache,
  );

  // Seed from cached account models until pi's startup refresh replaces them.
  const models = loadInitialModels(modelCache).map(piModel);

  unregisterSessionCleanup?.();
  unregisterSessionCleanup = attachSessionResourceCleanup(piAi, (sessionId) => {
    if (sessionId) void retireSessionIfLoaded(sessionId);
    else void shutdownRuntime();
  });

  pi.registerCommand("pi-agy-cli-status", {
    description: "Show Antigravity CLI (agy) availability and auth status",
    handler: async (_args, ctx) => {
      const status = await probeCliAuthStatus();
      ctx.ui.notify(describeCliAuthStatus(status), "info");
    },
  });

  pi.on("cache_warming_decision", (_event, ctx) => {
    if (ctx.model?.provider === PROVIDER_ID) {
      return { action: "stop" };
    }

    return undefined;
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (
      ctx.model?.provider === PROVIDER_ID &&
      event.reason === "threshold" &&
      ctx.model.contextWindow <= 0
    ) {
      return { cancel: true };
    }

    return undefined;
  });

  pi.on("session_shutdown", async () => {
    await shutdownRuntime();
  });

  pi.on("session_start", async (_event, ctx) => {
    await retireSessionIfLoaded(getSessionKey(ctx));
  });

  // No model_select retirement: the episode switches the warm agy session's
  // model in place (session/set_model) and only respawns for a vendor change.

  pi.on("session_tree", async (_event, ctx) => {
    await retireSessionIfLoaded(getSessionKey(ctx));
  });

  pi.on("session_compact", async (_event, ctx) => {
    await retireSessionIfLoaded(getSessionKey(ctx));
  });

  pi.registerProvider(PROVIDER_ID, {
    baseUrl: PROVIDER_ID,
    apiKey: "unused",
    api: PROVIDER_ID,
    models,
    refreshModels: async (context) => (await refreshModels(context.signal)).map(piModel),
    streamSimple: (model, context, options) => {
      const stream = piAi.createAssistantMessageEventStream();
      void loadRuntime()
        .then((runtime) => runtime.startEpisode(stream, model, context, options))
        .catch((cause: unknown) => failStream(stream, model, cause));

      return stream;
    },
  });
}
