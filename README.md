<p align="center">
  <img src="./assets/logo.svg" alt="Codex Director Logo" width="96" height="96" />
</p>

<h1 align="center">Codex Director</h1>

<p align="center">
  <strong>Dual-Brain Antigravity Plugin: Gemini as your Creative &amp; Aesthetic Director · OpenAI Codex as your Asynchronous Engineering Executor</strong>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="#why-codex-director">Why</a> ·
  <a href="#features">Features</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#provider--cc-switch-compatibility">CC Switch &amp; Auth</a> ·
  <a href="#architecture">Architecture</a>
</p>

---

## Why Codex Director?

Different frontier models excel at different halves of building great software:

- **Gemini (Antigravity)** shines at human-aligned visual taste, product intuition, empathetic communication, UX microcopy, and multimodal visual inspection.
- **OpenAI Codex** shines at long-horizon coding execution, multi-file refactoring, deep backend/algorithmic engineering, and test-driven bug fixing.

Instead of turning Gemini into a dumb prompt forwarder, **Codex Director** pairs both models in a structured **Creative Director × Lead Engineer studio loop**:

1. **Intent & Taste Translation (Gemini)**: You talk naturally with Gemini. Gemini clarifies vague aesthetic and product goals and drafts a crisp **Engineering & Aesthetic Work Order** (tokens, copywriting guardrails, file boundaries, verification commands).
2. **Asynchronous Execution (Codex via `codex app-server`)**: Codex runs locally inside OS sandboxing over persistent JSON-RPC 2.0 (`codex app-server`), while Gemini supervises with non-blocking `task_id` handles, live mid-turn steering (`turn/steer`), and interactive approvals.
3. **Dual Engineering + Aesthetic QA (Gemini)**: Gemini inspects `git diff` + rendered visuals, polishes typography/spacing/microcopy directly, or sends surgical revisions back to the exact same Codex `thread_id`.

---

## Features

- **Smart Auto-Triage (Default)**: Everyday conversation, naming, copywriting, and small 1–2 file aesthetic edits stay directly with Gemini (zero extra latency). Heavy engineering, multi-file refactors, and full-stack implementation are automatically delegated to Codex—with instant user override anytime.
- **Native `codex app-server` Protocol (2026+)**: Built directly on OpenAI's official JSON-RPC 2.0 `codex app-server` protocol (replacing the retired `codex mcp-server`).
- **Async Handle Pattern (Zero MCP Timeouts)**: `codex_dispatch` returns a `task_id` in `< 1s`, paired with bounded 22-second event-driven `codex_wait` windows so long 5–10 minute engineering runs never hit MCP client timeouts.
- **Live Mid-Turn Steering & Bidirectional Approvals**: Course-correct Codex mid-execution via `turn/steer` and approve/decline out-of-sandbox commands cleanly without deadlocks or unsafe `--approval-policy never` flags.
- **First-Class CC Switch & Third-Party Relay Support**:
  - Zero secrets stored by this plugin; strictly read-only inspection of `~/.codex/config.toml` and `~/.codex/auth.json`.
  - **Automatic Hot-Reload**: Switch providers or keys in **CC Switch** anytime—Codex Director detects file fingerprint changes and cleanly restarts `codex app-server` between tasks without restarting Antigravity.
  - **Codex Desktop Noise Isolation**: Automatically suppresses desktop-only `notify` hooks and `node_repl` named-pipe delays so cold start takes ~100 ms instead of timing out.
  - **Graceful Relay Diagnostics**: Surfaces clear `modelNotFound` catalog hints and automatic text fallback when a third-party relay rejects `localImage` payloads.
- **Workspace Write-Lock Hook & Isolated `git worktree`**:
  - A cross-platform `PreToolUse` hook prevents Gemini from colliding with files while Codex holds an active in-place write lock.
  - High-risk refactors can run in an isolated temporary `git worktree` branch and merge only after QA passes.
- **Codex Studio Side-Pane Dashboard (Antigravity MCP App)**:
  - Native Antigravity side-pane (`aux_pane`) & global view inheriting host light/dark theme tokens.
  - Watch live activity timelines, click **Allow / Decline** on pending approvals, send live steering notes, inspect syntax-highlighted diffs, jump straight to workspace files via `toggle-aux-pane`, and attach task context pills back into your Gemini chat.

---

## Architecture

```mermaid
sequenceDiagram
    actor User as "You"
    participant Gemini as "Gemini (Creative Director & QA)"
    participant MCP as "Codex Director MCP Bridge"
    participant UI as "Codex Studio (Side-Pane App)"
    participant Codex as "codex app-server (JSON-RPC 2.0)"

    User->>Gemini: Natural language & aesthetic intent
    Note over Gemini: Smart Auto-Triage & Work Order Contract
    Gemini->>MCP: codex_dispatch(prompt, cwd, sandbox, worktree?)
    MCP-->>Gemini: Instant task_id & thread_id (< 1s)
    MCP->>Codex: thread/start + turn/start
    UI-->>MCP: Live polling (app-only tools, zero chat tokens)

    alt Approval Needed or Drift Detected
        Codex->>MCP: item/*/requestApproval
        MCP-->>UI: Highlight approval banner
        MCP-->>Gemini: Wake codex_wait immediately
        Gemini->>MCP: codex_approve / codex_steer
        MCP->>Codex: Decision / turn/steer
    end

    Codex-->>MCP: turn/completed
    Gemini->>MCP: codex_review_pack(task_id)
    Note over Gemini: Code + Visual/Aesthetic QA (polish or resume thread)
    Gemini->>User: Warm, clear human-centric delivery
```

---

## Prerequisites

1. **Node.js `>= 20`** on your `PATH`.
2. **OpenAI Codex CLI** (any of the following—auto-discovered automatically):
   - Standalone CLI (`npm install -g @openai/codex` or official installer), **or**
   - **Codex Desktop App** (Windows Store / macOS `/Applications/Codex.app`), **or**
   - **Codex VS Code / Cursor extension** bundled binary, **or**
   - Explicit `CODEX_DIRECTOR_BINARY` environment variable.
3. **Antigravity** (desktop/IDE/CLI with plugin & MCP App support).

---

## Installation

### Option A: From GitHub Releases (Fastest — Prebuilt)

1. Download `codex-director-vX.Y.Z.zip` from [GitHub Releases](../../releases).
2. Extract the `codex-director/` folder into your Antigravity global plugins directory:
   - **Windows**: `%USERPROFILE%\.gemini\config\plugins\codex-director\`
   - **macOS / Linux**: `~/.gemini/config/plugins/codex-director/`
3. Open Antigravity and ask Gemini: *"Check Codex health"* or open **Codex Studio** from the side-pane `+` menu.

### Option B: Build from Source

```bash
git clone https://github.com/Dr-zha/codex-director.git
cd codex-director
npm install
npm run check          # typecheck + unit tests + build backend & MCP App UI
npm run install:local  # installs self-contained bundle to ~/.gemini/config/plugins/codex-director
```

---

## Provider & CC Switch Compatibility

Codex Director never stores API keys and works transparently with all three Codex auth setups:

| Setup | How Codex Director Works With It |
| :--- | :--- |
| **CC Switch + Third-Party Relay** | Reads `~/.codex/config.toml`, `~/.codex/auth.json`, and `model_catalog_json` read-only. Requires `wire_api = "responses"`. Switching providers in CC Switch triggers automatic reload between tasks. |
| **Official OpenAI API Key** | Set `OPENAI_API_KEY` or `CODEX_API_KEY` in your environment (or `~/.codex/auth.json`). |
| **ChatGPT Plus / Pro / Team OAuth** | Run `codex login` once; Codex Director automatically reuses the saved session. |

### Environment Variables (Optional)

- `CODEX_DIRECTOR_BINARY`: Explicit path to a specific `codex` / `codex.exe` binary.
- `CODEX_DIRECTOR_MODEL`: Optional default model slug override when your relay uses a specific model ID.
- `CODEX_DIRECTOR_KEEP_DESKTOP_PLUGINS=1`: Disable automatic suppression of Codex Desktop `notify` and `node_repl` config keys.

---

## MCP Tools Exposed

### Model Tools (Visible to Gemini)
- `codex_health` — Binary discovery, `app-server` handshake, redacted CC Switch / provider diagnostics.
- `codex_dispatch` — Non-blocking async dispatch (supports `thread_id` resume, `model`, `sandbox`, `reasoning_effort`, `local_images`, `use_worktree`).
- `codex_wait` — Bounded event-driven wait (`0–25s`, wakes immediately on completion/error/approval).
- `codex_steer` — Mid-turn live course correction (`turn/steer`).
- `codex_approve` — Resolve paused command/file/permission approvals (`accept`, `acceptForSession`, `decline`, `cancel`).
- `codex_interrupt` — Safely halt active turns and release workspace write locks.
- `codex_review_pack` — Aggregate final response, `git diff --stat`, changed files, unified diff excerpt, and token usage.
- `codex_worktree_action` — Merge or discard an isolated `git worktree` branch after QA.
- `open_codex_studio` — Launch or refresh the **Codex Studio** interactive side-pane MCP App.

### App-Only Tools (`visibility: ["app"]`)
Used exclusively by the side-pane UI (`app_get_dashboard_state`, `app_get_task_diff`, `app_decide_approval`, `app_steer_task`, `app_interrupt_task`, `app_worktree_action`) so dashboard polling and clicks burn **zero** conversation tokens.

---

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript checks for backend + React UI
npm test            # Unit & integration tests with mock codex app-server (no API key needed)
npm run build       # Bundles dist/server.mjs, dist/guard-hook.mjs, and dist/ui/dashboard.html
npm run check       # Runs typecheck + test + build
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

---

## License

[MIT](./LICENSE)
