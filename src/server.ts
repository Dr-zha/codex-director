import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CodexAppServerClient } from "./codex/app-server-client.js";
import { redactSecrets } from "./codex/redact.js";
import { CodexTaskManager } from "./orchestration/task-manager.js";

const APP_URI = "ui://codex-director/dashboard.html";
const APP_MIME = "text/html;profile=mcp-app";

function parseCliDataDir(): string {
  const idx = process.argv.indexOf("--data-dir");
  if (idx !== -1 && process.argv[idx + 1]) {
    return path.resolve(process.argv[idx + 1]!);
  }
  if (process.env.PLUGIN_DATA) {
    return path.resolve(process.env.PLUGIN_DATA);
  }
  return path.join(os.homedir(), ".codex-director-data");
}

function resolveDashboardHtmlPath(): string {
  if (process.env.CODEX_DIRECTOR_UI_HTML && existsSync(process.env.CODEX_DIRECTOR_UI_HTML)) {
    return process.env.CODEX_DIRECTOR_UI_HTML;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(__dirname, "ui", "dashboard.html"),
    path.resolve(__dirname, "..", "dist", "ui", "dashboard.html"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0]!;
}

function loadDashboardHtml(): string {
  const htmlPath = resolveDashboardHtmlPath();
  if (existsSync(htmlPath)) {
    return readFileSync(htmlPath, "utf8");
  }
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Codex Studio</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 24px;">
    <h2>Codex Studio UI bundle not built</h2>
    <p>Run <code>npm run build</code> in the codex-director plugin directory to generate <code>dist/ui/dashboard.html</code>.</p>
  </body>
</html>`;
}

function okResult(text: string, structuredContent?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function errResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: redactSecrets(message) }],
  };
}

const DispatchSchema = z.object({
  prompt: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().optional(),
  thread_id: z.string().optional(),
  model: z.string().optional(),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  approval_policy: z.enum(["on-request", "untrusted", "never"]).optional(),
  reasoning_effort: z.string().optional(),
  local_images: z.array(z.string()).optional(),
  use_worktree: z.boolean().optional(),
});

const WaitSchema = z.object({
  task_id: z.string().min(1),
  timeout_seconds: z.number().min(0).max(25).optional(),
});

const SteerSchema = z.object({
  task_id: z.string().min(1),
  instruction: z.string().min(1),
  local_images: z.array(z.string()).optional(),
});

const ApproveSchema = z.object({
  approval_id: z.string().min(1),
  decision: z.enum(["accept", "acceptForSession", "decline", "cancel"]),
  answers: z.record(z.string(), z.object({ answers: z.array(z.string()) })).optional(),
});

const TaskIdSchema = z.object({
  task_id: z.string().min(1),
});

const ReviewPackSchema = z.object({
  task_id: z.string().min(1),
  max_diff_chars: z.number().int().min(1000).max(120_000).optional(),
});

const WorktreeActionSchema = z.object({
  task_id: z.string().min(1),
  action: z.enum(["merge", "discard"]),
});

const TaskDiffSchema = z.object({
  task_id: z.string().min(1),
  file_path: z.string().optional(),
});

export function createCodexDirectorServer(manager: CodexTaskManager): Server {
  const server = new Server(
    {
      name: "codex-director",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  const PANE_META = {
    ui: { resourceUri: APP_URI },
    "com.google.antigravity/ui": {
      entrypoints: [
        { type: "aux_pane", title: "Codex Studio" },
        { type: "global", title: "Codex Studio" },
      ],
    },
  };

  const APP_ONLY_META = {
    ui: { visibility: ["app"] },
  };

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: "Codex Studio Dashboard",
        description: "Live side-pane monitoring, approval, steering, and diff inspection dashboard for Codex Director.",
        mimeType: APP_MIME,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== APP_URI) {
      throw new Error(`Unknown resource URI: ${request.params.uri}`);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: loadDashboardHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "codex_health",
        description:
          "Inspect Codex CLI binary discovery, codex app-server connectivity, and secret-redacted CC Switch / third-party provider configuration (auto-reloads if config.toml changed).",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "codex_dispatch",
        description:
          "Dispatch an asynchronous engineering work order to Codex via codex app-server and immediately return a task_id & thread_id (non-blocking, prevents MCP timeouts). Supports reusing thread_id for follow-up revisions, passing local_images for visual references/screenshots, and optional git worktree isolation.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "Structured engineering & aesthetic work order for Codex." },
            cwd: { type: "string", description: "Absolute workspace path where Codex should operate." },
            title: { type: "string", description: "Short human-readable task title for the dashboard." },
            thread_id: { type: "string", description: "Optional existing thread_id to resume with full prior context." },
            model: { type: "string", description: "Optional explicit model slug override (defaults to active ~/.codex/config.toml model)." },
            sandbox: {
              type: "string",
              enum: ["read-only", "workspace-write", "danger-full-access"],
              description: "OS sandbox policy (defaults to workspace-write).",
            },
            approval_policy: {
              type: "string",
              enum: ["on-request", "untrusted", "never"],
              description: "Approval policy (defaults to on-request).",
            },
            reasoning_effort: {
              type: "string",
              description: "Reasoning effort level (e.g., low, medium, high, xhigh).",
            },
            local_images: {
              type: "array",
              items: { type: "string" },
              description: "Optional local image paths (design mockups or rendered screenshots).",
            },
            use_worktree: {
              type: "boolean",
              description: "When true, creates an isolated temporary git worktree branch for safe large refactors.",
            },
          },
          required: ["prompt", "cwd"],
        },
      },
      {
        name: "codex_wait",
        description:
          "Wait up to 25 seconds for a running Codex task to finish, fail, or pause for approval; wakes immediately on state changes and returns a concise progress digest without hitting MCP timeouts.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string", description: "Task ID returned by codex_dispatch." },
            timeout_seconds: {
              type: "number",
              description: "Max wait window in seconds (0-25, default 22).",
            },
          },
          required: ["task_id"],
        },
      },
      {
        name: "codex_steer",
        description:
          "Inject live mid-turn steering guidance into an actively running Codex turn (via turn/steer) without aborting its progress.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            instruction: { type: "string", description: "Concise course-correction instruction." },
            local_images: { type: "array", items: { type: "string" } },
          },
          required: ["task_id", "instruction"],
        },
      },
      {
        name: "codex_approve",
        description:
          "Resolve a paused Codex approval request (command execution, out-of-sandbox file write, or permissions) so the active turn resumes.",
        inputSchema: {
          type: "object",
          properties: {
            approval_id: { type: "string" },
            decision: {
              type: "string",
              enum: ["accept", "acceptForSession", "decline", "cancel"],
            },
            answers: {
              type: "object",
              description: "Optional structured answers map for item/tool/requestUserInput requests.",
            },
          },
          required: ["approval_id", "decision"],
        },
      },
      {
        name: "codex_interrupt",
        description: "Safely interrupt an active Codex turn and release any workspace write lock.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
          },
          required: ["task_id"],
        },
      },
      {
        name: "codex_review_pack",
        description:
          "Aggregate the completed Codex message, git diff --stat, changed files, unified diff excerpt, token usage, and worktree status for Gemini's engineering + aesthetic QA review. Also supports merging or discarding a worktree via codex_worktree_action.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            max_diff_chars: { type: "number" },
          },
          required: ["task_id"],
        },
      },
      {
        name: "codex_worktree_action",
        description:
          "Merge an approved isolated git worktree branch back into the main workspace or discard it cleanly.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            action: { type: "string", enum: ["merge", "discard"] },
          },
          required: ["task_id", "action"],
        },
      },
      {
        name: "open_codex_studio",
        description:
          "Open or refresh the Codex Studio interactive side-pane dashboard to inspect live Codex execution, pending approvals, real-time steering, and diffs.",
        inputSchema: {
          type: "object",
          properties: {},
        },
        _meta: PANE_META,
      },
      // App-only tools (hidden from the LLM, called exclusively by the side-pane UI)
      {
        name: "app_get_dashboard_state",
        description: "Fetch live redacted state snapshot for Codex Studio UI.",
        inputSchema: { type: "object", properties: {} },
        _meta: APP_ONLY_META,
      },
      {
        name: "app_get_task_diff",
        description: "Fetch full git diff for a task or specific file inside Codex Studio UI.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            file_path: { type: "string" },
          },
          required: ["task_id"],
        },
        _meta: APP_ONLY_META,
      },
      {
        name: "app_decide_approval",
        description: "Approve or decline a pending Codex approval from the UI.",
        inputSchema: {
          type: "object",
          properties: {
            approval_id: { type: "string" },
            decision: { type: "string", enum: ["accept", "acceptForSession", "decline", "cancel"] },
          },
          required: ["approval_id", "decision"],
        },
        _meta: APP_ONLY_META,
      },
      {
        name: "app_steer_task",
        description: "Send live steering instruction from the UI.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            instruction: { type: "string" },
          },
          required: ["task_id", "instruction"],
        },
        _meta: APP_ONLY_META,
      },
      {
        name: "app_interrupt_task",
        description: "Interrupt an active Codex task from the UI.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
          },
          required: ["task_id"],
        },
        _meta: APP_ONLY_META,
      },
      {
        name: "app_worktree_action",
        description: "Merge or discard a task's git worktree from the UI.",
        inputSchema: {
          type: "object",
          properties: {
            task_id: { type: "string" },
            action: { type: "string", enum: ["merge", "discard"] },
          },
          required: ["task_id", "action"],
        },
        _meta: APP_ONLY_META,
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs = {} } = request.params;
    try {
      switch (name) {
        case "codex_health": {
          const info = await manager.health();
          return okResult(JSON.stringify(info, null, 2), info as unknown as Record<string, unknown>);
        }
        case "codex_dispatch": {
          const args = DispatchSchema.parse(rawArgs);
          const res = await manager.dispatch({
            prompt: args.prompt,
            cwd: args.cwd,
            title: args.title,
            threadId: args.thread_id,
            model: args.model,
            sandbox: args.sandbox,
            approvalPolicy: args.approval_policy,
            reasoningEffort: args.reasoning_effort,
            localImages: args.local_images,
            useWorktree: args.use_worktree,
          });
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_wait": {
          const args = WaitSchema.parse(rawArgs);
          const res = await manager.wait(args.task_id, args.timeout_seconds ?? 22);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_steer": {
          const args = SteerSchema.parse(rawArgs);
          const res = await manager.steer(args.task_id, args.instruction, args.local_images ?? []);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_approve": {
          const args = ApproveSchema.parse(rawArgs);
          const res = manager.approve(args.approval_id, args.decision, args.answers);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_interrupt": {
          const args = TaskIdSchema.parse(rawArgs);
          const res = await manager.interrupt(args.task_id);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_review_pack": {
          const args = ReviewPackSchema.parse(rawArgs);
          const res = manager.reviewPack(args.task_id, args.max_diff_chars ?? 36_000);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "codex_worktree_action": {
          const args = WorktreeActionSchema.parse(rawArgs);
          const res = manager.manageWorktree(args.task_id, args.action);
          return okResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
        }
        case "open_codex_studio": {
          const snapshot = manager.getDashboardSnapshot();
          const summary = `Codex Studio ready (tasks=${snapshot.tasks.length}, pendingApprovals=${snapshot.pendingApprovals.length}, provider=${snapshot.config.modelProvider ?? "default"}, model=${snapshot.config.activeModel ?? "default"}).`;
          return okResult(summary, snapshot as unknown as Record<string, unknown>);
        }
        // App-only UI endpoints
        case "app_get_dashboard_state": {
          const snapshot = manager.getDashboardSnapshot();
          return okResult("ok", snapshot as unknown as Record<string, unknown>);
        }
        case "app_get_task_diff": {
          const args = TaskDiffSchema.parse(rawArgs);
          const diffPack = manager.getTaskFileDiff(args.task_id, args.file_path);
          return okResult("ok", diffPack as unknown as Record<string, unknown>);
        }
        case "app_decide_approval": {
          const args = ApproveSchema.parse(rawArgs);
          const res = manager.approve(args.approval_id, args.decision);
          return okResult("ok", res as unknown as Record<string, unknown>);
        }
        case "app_steer_task": {
          const args = SteerSchema.parse(rawArgs);
          const res = await manager.steer(args.task_id, args.instruction);
          return okResult("ok", res as unknown as Record<string, unknown>);
        }
        case "app_interrupt_task": {
          const args = TaskIdSchema.parse(rawArgs);
          const res = await manager.interrupt(args.task_id);
          return okResult("ok", res as unknown as Record<string, unknown>);
        }
        case "app_worktree_action": {
          const args = WorktreeActionSchema.parse(rawArgs);
          const res = manager.manageWorktree(args.task_id, args.action);
          return okResult("ok", res as unknown as Record<string, unknown>);
        }
        default:
          return errResult(`Unknown tool: ${name}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errResult(msg);
    }
  });

  return server;
}

async function main(): Promise<void> {
  const dataDir = parseCliDataDir();
  const client = new CodexAppServerClient();
  const manager = new CodexTaskManager(client, dataDir);
  const server = createCodexDirectorServer(manager);

  const shutdown = async () => {
    await client.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.on("end", () => void shutdown());

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntryPoint =
  process.argv[1] &&
  (process.argv[1].endsWith("server.mjs") || process.argv[1].endsWith("server.ts"));

if (isEntryPoint) {
  main().catch((err) => {
    console.error("[codex-director] Fatal server error:", err);
    process.exit(1);
  });
}
