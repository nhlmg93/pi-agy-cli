/**
 * Read-only SQLite telemetry for `agy acp` sessions:
 * - Decodes authoritative per-model `max_context_tokens` / `estimated_tokens_used`
 *   from `gen_metadata.data` (protobuf wire path `1 -> 9 -> 10 -> {1, 4}`).
 * - Inspects terminal `steps` rows (`step_type = 17`) on `end_turn` to surface
 *   hidden upstream API errors (quota, 429, invalid thinking signature, 404, 400).
 */

import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Option, Schema } from "effect";

const ErrnoErrorSchema = Schema.Struct({
  code: Schema.String,
});

const MaxIdxRowSchema = Schema.Struct({
  maxIdx: Schema.optional(Schema.NullOr(Schema.Number)),
});

const StepBlobSchema = Schema.Union([Schema.String, Schema.Uint8Array]);

const MetaRowSchema = Schema.Struct({
  idx: Schema.optional(Schema.NullOr(Schema.Number)),
  data: Schema.optional(Schema.NullOr(StepBlobSchema)),
});

const StepRowSchema = Schema.Struct({
  idx: Schema.optional(Schema.NullOr(Schema.Number)),
  step_type: Schema.optional(Schema.NullOr(Schema.Number)),
  error_details: Schema.optional(Schema.NullOr(StepBlobSchema)),
  step_payload: Schema.optional(Schema.NullOr(StepBlobSchema)),
});

type StepRow = Schema.Schema.Type<typeof StepRowSchema>;

const decodeErrnoError = Schema.decodeUnknownOption(ErrnoErrorSchema);
const decodeMaxIdxRow = Schema.decodeUnknownOption(MaxIdxRowSchema);
const decodeMetaRow = Schema.decodeUnknownOption(MetaRowSchema);
const decodeStepRow = Schema.decodeUnknownOption(StepRowSchema);

const EMPTY_BYTES = new Uint8Array(0);
const MAX_VARINT_SHIFT = 63n;
const DEFAULT_MAX_META_ROWS = 64;

const QUOTA_RE = /quota|QUOTA_EXHAUSTED|quotaResetTimeStamp|quotaResetDelay/i;
const INVALID_THINKING_SIG_RE = /invalid.*thought.*signature|thought_signature|thinking signature/i;
const RATE_LIMIT_RE = /RESOURCE_EXHAUSTED|\b429\b|rate.?limit/i;
const NOT_FOUND_RE = /\b404\b|NOT_FOUND/i;
const INVALID_ARGUMENT_RE = /\b400\b|INVALID_ARGUMENT/i;

export interface ContextWindowMetadata {
  readonly maxContextTokens?: number;
  readonly estimatedTokensUsed?: number;
}

export interface HiddenTurnError {
  readonly kind:
    | "quota"
    | "invalid_thinking_signature"
    | "rate_limit"
    | "transient_not_found"
    | "model_not_found"
    | "invalid_request";
  readonly message: string;
  readonly dirtySession?: boolean;
}

export interface SessionCursors {
  readonly nextMetaIdx: number;
  readonly lastStepIdx: number;
}

export interface SessionTurnTelemetry {
  readonly maxContextTokens?: number;
  readonly estimatedTokensUsed?: number;
  readonly hiddenError?: HiddenTurnError;
  readonly nextMetaIdx: number;
  readonly lastStepIdx: number;
}

function isValidSessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    !/[^A-Za-z0-9._-]/.test(sessionId) &&
    sessionId !== "." &&
    !sessionId.includes("..")
  );
}

export function resolveAgyAppDataDir(appDataDir?: string): string {
  if (appDataDir) return appDataDir;

  return join(homedir(), ".gemini", "antigravity-cli");
}

function resolveContainedDbPath(appDataDir: string, sessionId: string): string | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  const convDir = join(appDataDir, "conversations");

  try {
    const convStat = lstatSync(convDir);

    if (convStat.isSymbolicLink() || !convStat.isDirectory()) return undefined;
    const realConvDir = realpathSync(convDir);

    const dbPath = join(convDir, `${sessionId}.db`);
    const dbStat = lstatSync(dbPath);

    if (dbStat.isSymbolicLink() || !dbStat.isFile()) return undefined;
    const realDbPath = realpathSync(dbPath);
    const rel = relative(realConvDir, realDbPath);

    if (rel.startsWith("..") || isAbsolute(rel)) return undefined;

    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = dbPath + suffix;

      try {
        const s = lstatSync(sidecar);

        if (s.isSymbolicLink() || !s.isFile()) return undefined;
      } catch (err) {
        const errno = decodeErrnoError(err);

        if (Option.isNone(errno) || errno.value.code !== "ENOENT") return undefined;
      }
    }

    return realDbPath;
  } catch {
    return undefined;
  }
}

function readVarint(
  buf: Uint8Array,
  start: number,
): { readonly value: bigint; readonly next: number } | undefined {
  let value = 0n;
  let shift = 0n;
  let pos = start;

  while (pos < buf.length && shift <= MAX_VARINT_SHIFT) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;

    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }

  return undefined;
}

function skipField(buf: Uint8Array, pos: number, wireType: number): number | undefined {
  if (wireType === 0) return readVarint(buf, pos)?.next;

  if (wireType === 1) return pos + 8 <= buf.length ? pos + 8 : undefined;

  if (wireType === 2) {
    const len = readVarint(buf, pos);

    if (len === undefined) return undefined;
    const byteLen = Number(len.value);

    if (!Number.isSafeInteger(byteLen) || byteLen < 0) return undefined;
    const end = len.next + byteLen;

    return end <= buf.length ? end : undefined;
  }

  if (wireType === 5) return pos + 4 <= buf.length ? pos + 4 : undefined;

  return undefined;
}

function scanMessage<T>(
  buf: Uint8Array,
  targetField: number,
  expectedWireType: 0 | 2,
  onMatch: (payload: Uint8Array, varint: bigint) => T | undefined,
): T | undefined {
  let pos = 0;
  let result: T | undefined;

  while (pos < buf.length) {
    const tag = readVarint(buf, pos);

    if (tag === undefined) break;
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);

    if (fieldNumber <= 0) break;

    if (fieldNumber === targetField && wireType === expectedWireType) {
      if (wireType === 0) {
        const val = readVarint(buf, pos);

        if (val === undefined) break;
        pos = val.next;
        const matched = onMatch(EMPTY_BYTES, val.value);

        if (matched !== undefined) result = matched;
        continue;
      }

      const len = readVarint(buf, pos);

      if (len === undefined) break;
      const byteLen = Number(len.value);

      if (!Number.isSafeInteger(byteLen) || byteLen < 0) break;
      const end = len.next + byteLen;

      if (end > buf.length) break;
      const matched = onMatch(buf.subarray(len.next, end), 0n);

      if (matched !== undefined) result = matched;
      pos = end;
      continue;
    }

    const next = skipField(buf, pos, wireType);

    if (next === undefined) break;
    pos = next;
  }

  return result;
}

function decodeCtxWindow(ctxWindow: Uint8Array): ContextWindowMetadata | undefined {
  let maxContextTokens: number | undefined;
  let estimatedTokensUsed: number | undefined;
  let pos = 0;

  while (pos < ctxWindow.length) {
    const tag = readVarint(ctxWindow, pos);

    if (tag === undefined) break;
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);

    if (fieldNumber <= 0) break;

    if (wireType === 0 && (fieldNumber === 1 || fieldNumber === 4)) {
      const val = readVarint(ctxWindow, pos);

      if (val === undefined) break;
      pos = val.next;
      const num = Number(val.value);

      if (val.value > 0n && Number.isSafeInteger(num)) {
        if (fieldNumber === 1) estimatedTokensUsed = num;
        else maxContextTokens = num;
      }

      continue;
    }

    const next = skipField(ctxWindow, pos, wireType);

    if (next === undefined) break;
    pos = next;
  }

  if (maxContextTokens === undefined && estimatedTokensUsed === undefined) return undefined;

  return { maxContextTokens, estimatedTokensUsed };
}

/**
 * Decodes context window telemetry from `gen_metadata.data` along protobuf path
 * `1 (chatModel) -> 9 (chatStart) -> 10 (ctxWindow) -> {1: estimated_tokens_used, 4: max_context_tokens}`.
 */
export function extractContextWindowMetadata(blob: Uint8Array): ContextWindowMetadata | undefined {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return undefined;

  return scanMessage(blob, 1, 2, (chatModel) =>
    scanMessage(chatModel, 9, 2, (chatStart) =>
      scanMessage(chatStart, 10, 2, (ctxWindow) => decodeCtxWindow(ctxWindow)),
    ),
  );
}

function extractPayloadField(payload: string, fieldName: string): string | undefined {
  const re = new RegExp(`"?${fieldName}"?\\s*[:=]\\s*"?([^",}\\s]+)"?`, "i");

  return re.exec(payload)?.[1];
}

function classifyStepError(payload: string, reachedModel: boolean): HiddenTurnError | undefined {
  if (!payload) return undefined;

  if (QUOTA_RE.test(payload)) {
    const resetTimestamp = extractPayloadField(payload, "quotaResetTimeStamp");

    const delay =
      extractPayloadField(payload, "quotaResetDelay") ?? extractPayloadField(payload, "retryDelay");

    const details: string[] = [];

    if (resetTimestamp) details.push(`resets at ${resetTimestamp}`);

    if (delay) details.push(`retry in ${delay}`);
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";

    return {
      kind: "quota",
      message: `Antigravity quota exceeded${suffix}`,
    };
  }

  if (INVALID_THINKING_SIG_RE.test(payload)) {
    return {
      kind: "invalid_thinking_signature",
      dirtySession: true,
      message:
        "Antigravity rejected an invalid thinking signature; rebuilding session on the next turn",
    };
  }

  if (RATE_LIMIT_RE.test(payload)) {
    const delay = extractPayloadField(payload, "retryDelay");
    const suffix = delay ? ` (retry in ${delay})` : "";

    return {
      kind: "rate_limit",
      message: `Antigravity rate limit exceeded (429 RESOURCE_EXHAUSTED)${suffix}`,
    };
  }

  if (NOT_FOUND_RE.test(payload)) {
    return reachedModel
      ? {
          kind: "transient_not_found",
          message: "Antigravity upstream stream returned 404 after reaching the model",
        }
      : {
          kind: "model_not_found",
          message: "Antigravity model is unavailable (404 NOT_FOUND)",
        };
  }

  if (INVALID_ARGUMENT_RE.test(payload)) {
    const detail = /Unable to process input image/i.test(payload)
      ? ": Unable to process input image"
      : "";

    return {
      kind: "invalid_request",
      message: `Antigravity rejected the request (400 INVALID_ARGUMENT)${detail}`,
    };
  }

  return undefined;
}

function decodeBlobAsText(blob: string | Uint8Array | null | undefined): string {
  if (blob === null || blob === undefined) return "";

  if (blob instanceof Uint8Array) return Buffer.from(blob).toString("utf8");

  return blob;
}

/** Reads current high-water marks before a prompt segment begins. */
export function readSessionCursors(appDataDir: string, sessionId: string): SessionCursors {
  const dbPath = resolveContainedDbPath(appDataDir, sessionId);

  if (!dbPath) return { nextMetaIdx: 0, lastStepIdx: -1 };
  let db: DatabaseSync | undefined;

  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 50 });

    const metaRow = decodeMaxIdxRow(
      db.prepare("SELECT MAX(idx) AS maxIdx FROM gen_metadata").get(),
    );

    const stepRow = decodeMaxIdxRow(db.prepare("SELECT MAX(idx) AS maxIdx FROM steps").get());

    const metaMax = Option.isSome(metaRow) ? metaRow.value.maxIdx : undefined;
    const stepMax = Option.isSome(stepRow) ? stepRow.value.maxIdx : undefined;
    const nextMetaIdx = metaMax !== null && metaMax !== undefined ? metaMax + 1 : 0;
    const lastStepIdx = stepMax !== null && stepMax !== undefined ? stepMax : -1;

    return { nextMetaIdx, lastStepIdx };
  } catch {
    return { nextMetaIdx: 0, lastStepIdx: -1 };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}

/**
 * Reads context window metadata (bounded to `DEFAULT_MAX_META_ROWS`) and
 * optionally inspects new terminal `steps` (`step_type = 17`) for hidden API errors.
 */
export function readSessionTurnTelemetry(
  appDataDir: string,
  sessionId: string,
  options: {
    readonly metaFloorIdx: number;
    readonly lastStepIdx: number;
    readonly checkHiddenErrors: boolean;
  },
): SessionTurnTelemetry | undefined {
  const dbPath = resolveContainedDbPath(appDataDir, sessionId);

  if (!dbPath) return undefined;
  let db: DatabaseSync | undefined;

  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 50 });

    let maxContextTokens: number | undefined;
    let estimatedTokensUsed: number | undefined;
    let nextMetaIdx = options.metaFloorIdx;

    const metaRows = db
      .prepare("SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx DESC LIMIT ?")
      .all(options.metaFloorIdx, DEFAULT_MAX_META_ROWS);

    for (const rawRow of metaRows) {
      const decodedRow = decodeMetaRow(rawRow);

      if (Option.isNone(decodedRow)) continue;
      const row = decodedRow.value;

      if (row.idx !== null && row.idx !== undefined && row.idx + 1 > nextMetaIdx) {
        nextMetaIdx = row.idx + 1;
      }

      if (row.data instanceof Uint8Array && maxContextTokens === undefined) {
        const decoded = extractContextWindowMetadata(row.data);

        if (decoded) {
          maxContextTokens = decoded.maxContextTokens;
          estimatedTokensUsed = decoded.estimatedTokensUsed;
        }
      }
    }

    let lastStepIdx = options.lastStepIdx;
    let hiddenError: HiddenTurnError | undefined;

    if (options.checkHiddenErrors) {
      const rawStepRows = db
        .prepare(
          "SELECT idx, step_type, error_details, step_payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 32",
        )
        .all(options.lastStepIdx);

      let reachedModel = false;
      const stepRows: StepRow[] = [];

      for (const rawRow of rawStepRows) {
        const decodedRow = decodeStepRow(rawRow);

        if (Option.isNone(decodedRow)) continue;
        const row = decodedRow.value;
        stepRows.push(row);

        if (row.idx !== null && row.idx !== undefined && row.idx > lastStepIdx) {
          lastStepIdx = row.idx;
        }

        if (row.step_type === 15) {
          reachedModel = true;
        }
      }

      const terminalErrorRow = stepRows.find((row) => row.step_type === 17);

      if (terminalErrorRow) {
        const combined =
          decodeBlobAsText(terminalErrorRow.error_details) +
          "\n" +
          decodeBlobAsText(terminalErrorRow.step_payload);

        hiddenError = classifyStepError(combined, reachedModel);
      }
    }

    return {
      maxContextTokens,
      estimatedTokensUsed,
      hiddenError,
      nextMetaIdx,
      lastStepIdx,
    };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on read-only handle.
    }
  }
}
