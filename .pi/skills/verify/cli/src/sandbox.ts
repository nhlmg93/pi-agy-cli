import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(CLI_SRC_DIR, "../../../../..");
export const SANDBOX_BASE_DIR = join(tmpdir(), "pi-agy-verify-sandboxes");

export interface SandboxHandle {
  readonly id: string;
  readonly rootDir: string;
  readonly workDir: string;
  readonly stateDir: string;
  readonly sessionsDir: string;
  readonly stubDir: string | undefined;
  readonly persist: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
}

function createSandboxId(): string {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const suffix = randomBytes(3).toString("hex");

  return `${stamp}-${suffix}`;
}

export function createSandbox(useStub: boolean, persist: boolean): SandboxHandle {
  mkdirSync(SANDBOX_BASE_DIR, { recursive: true });
  const id = createSandboxId();
  const rootDir = join(SANDBOX_BASE_DIR, id);
  const workDir = join(rootDir, "work");
  const stateDir = join(rootDir, "state");
  const sessionsDir = join(rootDir, "sessions");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  if (persist) {
    mkdirSync(sessionsDir, { recursive: true });
  }

  let stubDir: string | undefined;
  const currentPath = process.env.PATH ?? "";
  let nextPath = currentPath;

  if (useStub) {
    stubDir = join(rootDir, "stub");
    mkdirSync(stubDir, { recursive: true });
    const stubTarget = join(stubDir, "agy");
    copyFileSync(join(REPO_ROOT, "tests", "e2e", "agy-stub.cjs"), stubTarget);
    chmodSync(stubTarget, 0o755);
    nextPath = `${stubDir}:${currentPath}`;
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: nextPath,
    XDG_STATE_HOME: stateDir,
  };

  const cleanup = (): void => {
    rmSync(rootDir, { recursive: true, force: true });
  };

  return { id, rootDir, workDir, stateDir, sessionsDir, stubDir, persist, env, cleanup };
}

export function listSandboxes(): string[] {
  if (!existsSync(SANDBOX_BASE_DIR)) {
    return [];
  }

  return readdirSync(SANDBOX_BASE_DIR).toSorted();
}

export function removeSandbox(id: string): boolean {
  const safeId = basename(id);

  if (safeId !== id || safeId.length === 0) {
    return false;
  }

  const target = join(SANDBOX_BASE_DIR, safeId);

  if (!existsSync(target)) {
    return false;
  }

  rmSync(target, { recursive: true, force: true });

  return true;
}

export function removeAllSandboxes(): string[] {
  const ids = listSandboxes();

  for (const id of ids) {
    rmSync(join(SANDBOX_BASE_DIR, id), { recursive: true, force: true });
  }

  return ids;
}

export function runSandboxSession(
  sandbox: SandboxHandle,
  model: string,
  prompt: string | undefined,
): Promise<number> {
  const sessionArgs = sandbox.persist ? ["--session-dir", sandbox.sessionsDir] : ["--no-session"];
  const args = [...sessionArgs, "-ne", "-e", REPO_ROOT, "--model", model];

  if (prompt !== undefined) {
    args.push("-p", prompt);
  }

  return new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn("pi", args, {
      cwd: sandbox.workDir,
      env: sandbox.env,
      stdio: "inherit",
    });

    child.on("error", rejectExit);
    child.on("close", (code, signal) => {
      if (code !== null) {
        resolveExit(code);

        return;
      }

      resolveExit(signal ? 1 : 0);
    });
  });
}
