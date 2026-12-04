import { Command } from "commander";
import {
  createSandbox,
  listSandboxes,
  removeAllSandboxes,
  removeSandbox,
  runSandboxSession,
} from "./sandbox.ts";

interface SandboxCommandOptions {
  readonly model: string;
  readonly prompt?: string;
  readonly stub?: boolean;
  readonly persist?: boolean;
}

interface CleanCommandOptions {
  readonly list?: boolean;
  readonly all?: boolean;
}

const program = new Command()
  .name("verify")
  .description("Project verification capabilities built together with the user")
  .showHelpAfterError();

program
  .command("sandbox")
  .description(
    "Launch an isolated, non-persistent pi session with this repo's pi-agy-cli extension",
  )
  .option("-m, --model <model>", "Model spec to launch with", "pi-agy-cli/gemini-4-neon")
  .option("-p, --prompt <text>", "Run a single non-interactive prompt instead of interactive TUI")
  .option("--stub", "Put tests/e2e/agy-stub.cjs on PATH as `agy`")
  .option(
    "--persist",
    "Persist session history and traces inside the sandbox directory instead of deleting on exit",
  )
  .action(async (options: SandboxCommandOptions) => {
    const persist = Boolean(options.persist);
    const sandbox = createSandbox(Boolean(options.stub), persist);
    console.error(
      `[verify sandbox] id=${sandbox.id} model=${options.model} persist=${persist} root=${sandbox.rootDir}`,
    );

    try {
      const exitCode = await runSandboxSession(sandbox, options.model, options.prompt);
      process.exitCode = exitCode;
    } finally {
      if (persist) {
        console.error(
          `[verify sandbox] persisted sandbox: ${sandbox.id} (clean up with: tools clean ${sandbox.id})`,
        );
      } else {
        sandbox.cleanup();
      }
    }
  });

program
  .command("clean [id]")
  .description("List or remove persisted verification sandboxes")
  .option("-l, --list", "List persisted sandbox IDs")
  .option("-a, --all", "Remove all persisted sandboxes")
  .action((id: string | undefined, options: CleanCommandOptions) => {
    if (options.list) {
      const ids = listSandboxes();

      if (ids.length === 0) {
        console.log("No persisted sandboxes.");

        return;
      }

      for (const entry of ids) {
        console.log(entry);
      }

      return;
    }

    if (options.all) {
      const removed = removeAllSandboxes();
      console.log(`Removed ${removed.length} sandbox(es).`);

      return;
    }

    if (id === undefined) {
      console.error("Provide a sandbox <id>, --list, or --all.");
      process.exitCode = 1;

      return;
    }

    if (!removeSandbox(id)) {
      console.error(`Sandbox not found: ${id}`);
      process.exitCode = 1;

      return;
    }

    console.log(`Removed sandbox: ${id}`);
  });

if (process.argv.length === 2) program.help();

await program.parseAsync(process.argv);
