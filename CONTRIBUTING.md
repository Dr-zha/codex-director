# Contributing to Codex Director

Thank you for helping improve **Codex Director**!

## Development Setup

```bash
git clone https://github.com/Dr-zha/codex-director.git
cd codex-director
npm install
npm run check
```

## Project Layout

- `src/codex/` — Binary resolution, read-only CC Switch / `~/.codex` config watcher, secret redaction, and `codex app-server` JSON-RPC 2.0 client.
- `src/orchestration/` — Async Handle ID task manager, workspace write-lock guard, and `git worktree` lifecycle management.
- `src/hooks/` — Antigravity `PreToolUse` write-lock guard script (`hooks.json`).
- `src/server.ts` — MCP Server exposing model tools, `visibility: ["app"]` UI tools, and the `ui://codex-director/dashboard.html` MCP App resource.
- `web/` — React + Vite Singlefile Antigravity side-pane UI (`@modelcontextprotocol/ext-apps`).
- `rules/AGENTS.md` & `skills/codex-director/` — Smart Auto-Triage charter, Director SOP, and aesthetic QA references.
- `tests/` — Vitest suite backed by `tests/mock-app-server.mjs` (runs cleanly in CI without live API credentials).

## Pull Request Checklist

1. Run `npm run check` (`typecheck` + `test` + `build`) and ensure everything passes cleanly.
2. Never commit API keys, personal file paths, `.codex/` dumps, or local logs.
3. Keep `rules/AGENTS.md` concise so always-on context overhead stays minimal.
4. Add or update unit tests in `tests/` for protocol, config-watcher, hook, or orchestration changes.
