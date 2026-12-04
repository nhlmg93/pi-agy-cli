---
name: verify
description: "Run this project's verification capabilities when explicitly invoked by the user."
disable-model-invocation: true
---

# Verify

Only perform verification when the user invokes this skill.
Never independently invent or extend this skill or its tools/scripts.

Use the CLI in `cli/` beside this file. Discover command syntax through `--help`.

## Project context

- Every persisted sandbox must be removed via the CLI's cleanup command before finishing verification; leave zero persisted sandboxes behind.
