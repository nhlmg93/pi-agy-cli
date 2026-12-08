/**
 * Launch flags and environment construction for the `agy acp` subprocess.
 */

export interface AgyLaunchSpec {
  readonly binary: string;
  /** pi model id (agy model family); part of the warm-process launch signature. */
  readonly model: string;
  /** Concrete agy model id (effort variant) selected at launch. */
  readonly agyModelId: string;
  readonly cwd: string;
  readonly appDataDir?: string;
}

export function buildAgyArgs(spec: AgyLaunchSpec): readonly string[] {
  const args: string[] = ["acp", "--include-default-customizations=false"];

  if (spec.appDataDir) {
    args.push("--app-data-dir", spec.appDataDir);
  }

  return args;
}

const STRIPPED_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_HOME",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  // agy treats any of these as "SSH session detected" and switches to its
  // file-based token storage, ignoring the macOS Keychain sign-in. Under pi
  // over SSH that store is usually empty, so `agy acp` fails with
  // "Authentication required". Hiding them keeps agy on the Keychain; agy
  // still falls back to file storage itself if the keyring is unreachable.
  "SSH_CLIENT",
  "SSH_CONNECTION",
  "SSH_TTY",
] as const;

export function buildAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };

  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key];
  }

  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  env.PYTHONUNBUFFERED = "1";

  if (env.AGY_CLI_AUTO_COMPACT_OVERRIDE === undefined) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "100%";
  }

  return env;
}
