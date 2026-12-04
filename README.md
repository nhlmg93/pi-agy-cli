# pi-agy-cli

Use Antigravity (`agy`) models in [pi](https://github.com/earendil-works/pi). The official Antigravity CLI (`agy`) handles authentication and model communication; pi owns the prompt, tools, conversation history, and compaction.

Modeled on [`dmmulroy/pi-claude-cli`](https://github.com/dmmulroy/pi-claude-cli) on Effect 4 with Vite+ tooling.

## Requirements

- macOS or Linux
- Node 22.18+
- `agy` CLI installed and authenticated on `PATH`

## Development

```bash
vp install                 # pnpm via Vite+
vp run ready               # check, unit tests, scenarios, e2e
vp run trace -- tree --last
```

## Architecture

- `index.ts` — Effect-free extension entry point registering the `pi-agy-cli` provider, cache-warming veto, and compaction guard
- `src/provider-runtime.ts` — Effect runtime boundary (one fiber per call, single terminal event)
- `src/episode.ts` & `src/episode-mode.ts` — Episode orchestration (`turn | handoff | spawn`), prelude chunking, and dynamic tool deltas
- `src/agy-process-pool.ts` & `src/agy-process.ts` — Scoped warm `agy acp` process pool with process-group cleanup & background retirement
- `src/agy-cli.ts` & `src/cli-protocol.ts` — `agy acp --include-default-customizations=false` launch, hardened env, and fail-closed ACP JSON-RPC helpers
- `src/event-bridge.ts` — ACP stream events → pi `AssistantMessageEventStream`
- `src/mcp-inband.ts` & `src/tool-mapping.ts` — Loopback Streamable HTTP MCP bridge (bearer auth, SSE keepalives, `pi_await_result` relay, `pi_call_tool`, schema compaction, native image results)
- `src/session-db.ts` — Read-only SQLite telemetry for context window metadata and hidden upstream API errors
- `src/tracing.ts` & `scripts/trace.ts` — Content-free NDJSON span tracing
