# Provider & CC Switch Troubleshooting Guide

Codex Director supports all three Codex authentication topologies without storing secrets:
1. **CC Switch + Third-Party OpenAI-Compatible Relay** (`~/.codex/config.toml` custom `model_provider` + `~/.codex/auth.json`)
2. **Official OpenAI API Key** (`OPENAI_API_KEY` / `CODEX_API_KEY`)
3. **ChatGPT Plus / Pro / Team OAuth** (`codex login`)

## Common Issues & Fixes

### 1. `codexErrorInfo: "modelNotFound"`
- **Cause**: The default `model` written in `~/.codex/config.toml` is not enabled in the user's current third-party relay group.
- **Fix**:
  - Check `availableCatalogModels` returned by `codex_health` / `codex_wait`.
  - Pass an explicit `model: "<supported-slug>"` argument to `codex_dispatch`, or switch the active model/provider in **CC Switch** (Codex Director automatically detects `config.toml` changes and reloads `codex app-server` before the next task).

### 2. HTTP `404 Not Found` or `wire_api = "chat" is no longer supported`
- **Cause**: Modern Codex CLI (`2026+`) communicates exclusively via OpenAI's **Responses API** (`POST /v1/responses`) and removed legacy `wire_api = "chat"`.
- **Fix**: Ensure the CC Switch provider profile sets `wire_api = "responses"` and points to a relay endpoint that supports `/v1/responses`.

### 3. `imageFallbackSuggested: true`
- **Cause**: Some third-party relays accept text Responses payloads but reject `localImage` multimodal blocks.
- **Fix**: Inspect the screenshot yourself (Gemini is natively multimodal) and send Codex a text-only follow-up turn on the same `thread_id` describing the exact CSS/DOM/layout changes needed.

### 4. Binary Not Found or WindowsApps Permission Denied
- **Cause**: Codex Desktop's MSIX bundle can sometimes restrict external invocation on certain Windows configurations.
- **Fix**: Install the standalone global CLI via `npm install -g @openai/codex` (it automatically reuses your existing `~/.codex/config.toml` and CC Switch setup). You can also set `CODEX_DIRECTOR_BINARY` explicitly.
