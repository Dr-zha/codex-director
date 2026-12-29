import os from "node:os";
import path from "node:path";
import { WorkspaceGuard } from "../orchestration/workspace-guard.js";

interface PreToolUseInput {
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  cwd?: string;
  workspacePaths?: string[];
}

interface PreToolUseOutput {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
}

function extractTargetPath(args: Record<string, unknown> | undefined, fallbackCwd: string | undefined): string | null {
  if (args) {
    for (const key of ["Path", "TargetFile", "filePath", "path", "targetFile", "AbsolutePath"]) {
      const value = args[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return path.resolve(fallbackCwd ?? process.cwd(), value.trim());
      }
    }
  }
  return fallbackCwd ? path.resolve(fallbackCwd) : null;
}

export function evaluateWriteLock(
  input: PreToolUseInput,
  dataDir: string
): PreToolUseOutput {
  const targetPath = extractTargetPath(input.toolCall?.args, input.cwd);
  if (!targetPath) {
    return { decision: "allow" };
  }

  const guard = new WorkspaceGuard(dataDir);
  const lock = guard.findBlockingLock(targetPath);
  if (!lock) {
    return { decision: "allow" };
  }

  return {
    decision: "deny",
    reason: `Codex Director write lock is active for "${lock.cwd}" (task ${lock.taskId}). Wait for Codex via codex_wait or call codex_interrupt before editing files directly in this workspace, so edits never collide.`,
  };
}

async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main(): Promise<void> {
  const raw = await readStdin();
  const dataDir =
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".codex-director-data");

  let parsed: PreToolUseInput = {};
  try {
    if (raw.trim().length > 0) {
      parsed = JSON.parse(raw) as PreToolUseInput;
    }
  } catch {
    // Fail open on malformed stdin
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const result = evaluateWriteLock(parsed, dataDir);
  process.stdout.write(JSON.stringify(result) + "\n");
}

const isEntryPoint =
  process.argv[1] &&
  (process.argv[1].endsWith("guard-hook.mjs") || process.argv[1].endsWith("guard-hook.ts"));

if (isEntryPoint) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    process.exit(0);
  });
}
