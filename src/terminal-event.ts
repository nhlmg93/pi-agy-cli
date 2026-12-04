/**
 * Single terminal event helper for pi AssistantMessageEventStream.
 * Effect-free: imported eagerly by index.ts and src/provider-runtime.ts.
 */

import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";

const terminatedStreams = new WeakSet<AssistantMessageEventStream>();

export function isStreamTerminated(stream: AssistantMessageEventStream): boolean {
  return terminatedStreams.has(stream);
}

/** Claims the single terminal event for `stream`; returns `false` if already claimed. */
export function markStreamTerminated(stream: AssistantMessageEventStream): boolean {
  if (terminatedStreams.has(stream)) return false;
  terminatedStreams.add(stream);

  return true;
}

export function endStreamWithError(
  stream: AssistantMessageEventStream,
  output: AssistantMessage,
  stopReason: "error" | "aborted",
  errorMessage: string,
): boolean {
  if (!markStreamTerminated(stream)) return false;

  const finalMessage: AssistantMessage = {
    ...output,
    stopReason,
    errorMessage,
  };

  stream.push({ type: "error", reason: stopReason, error: finalMessage });
  stream.end();

  return true;
}
