import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { WorkspaceLockEntry, WorktreeInfo } from "../codex/protocol-types.js";
import { truncateText } from "../codex/redact.js";

export function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = normalizeFsPath(targetPath);
  const normDir = normalizeFsPath(dirPath);
  if (normTarget === normDir) return true;
  const sep = path.sep;
  const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
  return normTarget.startsWith(prefix);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists even if we can't signal it
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function runGit(cwd: string, args: string[], timeoutMs = 15_000): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export class WorkspaceGuard {
  readonly dataDir: string;
  readonly locksFilePath: string;
  readonly worktreesDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.locksFilePath = path.join(this.dataDir, "locks.json");
    this.worktreesDir = path.join(this.dataDir, "worktrees");
    mkdirSync(this.dataDir, { recursive: true });
  }

  getActiveLocks(): WorkspaceLockEntry[] {
    if (!existsSync(this.locksFilePath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.locksFilePath, "utf8")) as WorkspaceLockEntry[];
      if (!Array.isArray(raw)) return [];
      const alive = raw.filter(
        (entry) =>
          entry &&
          typeof entry.taskId === "string" &&
          typeof entry.normalizedCwd === "string" &&
          isPidAlive(entry.pid)
      );
      if (alive.length !== raw.length) {
        this.writeLocks(alive);
      }
      return alive;
    } catch {
      return [];
    }
  }

  acquireLock(taskId: string, cwd: string): WorkspaceLockEntry {
    const locks = this.getActiveLocks().filter((l) => l.taskId !== taskId);
    const entry: WorkspaceLockEntry = {
      taskId,
      cwd: path.resolve(cwd),
      normalizedCwd: normalizeFsPath(cwd),
      startedAt: new Date().toISOString(),
      pid: process.pid,
    };
    locks.push(entry);
    this.writeLocks(locks);
    return entry;
  }

  releaseLock(taskId: string): void {
    const locks = this.getActiveLocks();
    const filtered = locks.filter((l) => l.taskId !== taskId);
    if (filtered.length !== locks.length) {
      this.writeLocks(filtered);
    }
  }

  findBlockingLock(targetPath: string): WorkspaceLockEntry | null {
    const locks = this.getActiveLocks();
    for (const lock of locks) {
      if (isPathInsideDir(targetPath, lock.cwd)) {
        return lock;
      }
    }
    return null;
  }

  private writeLocks(locks: WorkspaceLockEntry[]): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.locksFilePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(locks, null, 2), "utf8");
    renameSync(tmp, this.locksFilePath);
  }

  isGitRepo(cwd: string): boolean {
    try {
      const out = runGit(cwd, ["rev-parse", "--is-inside-work-tree"], 4000).trim();
      return out === "true";
    } catch {
      return false;
    }
  }

  getGitRepoRoot(cwd: string): string | null {
    try {
      return path.resolve(runGit(cwd, ["rev-parse", "--show-toplevel"], 4000).trim());
    } catch {
      return null;
    }
  }

  createWorktree(taskId: string, cwd: string): WorktreeInfo {
    const repoRoot = this.getGitRepoRoot(cwd);
    if (!repoRoot) {
      throw new Error(
        `Cannot create git worktree: "${cwd}" is not inside a Git repository. Set use_worktree=false for non-git folders.`
      );
    }

    let baseRef = "HEAD";
    try {
      const headRef = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 4000).trim();
      if (headRef && headRef !== "HEAD") {
        baseRef = headRef;
      }
    } catch {
      // keep HEAD
    }

    // Ensure repository has at least one commit
    try {
      runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], 4000);
    } catch {
      throw new Error(
        `Cannot create git worktree: repository at "${repoRoot}" has no commits yet. Make an initial commit or run with use_worktree=false.`
      );
    }

    mkdirSync(this.worktreesDir, { recursive: true });
    const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "");
    const branchName = `codex-director/${safeId}`;
    const worktreePath = path.join(this.worktreesDir, safeId);

    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
    }

    runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, "HEAD"], 20_000);

    return {
      enabled: true,
      repoRoot,
      worktreePath,
      branchName,
      baseRef,
      status: "active",
    };
  }

  mergeWorktree(worktree: WorktreeInfo): { ok: boolean; message: string } {
    if (worktree.status !== "active") {
      return { ok: false, message: `Worktree is already ${worktree.status}.` };
    }
    try {
      // Stage and commit uncommitted changes inside the worktree first so merge captures everything cleanly
      const wtStatus = runGit(worktree.worktreePath, ["status", "--porcelain"]).trim();
      if (wtStatus.length > 0) {
        runGit(worktree.worktreePath, ["add", "-A"]);
        runGit(worktree.worktreePath, [
          "-c",
          "user.name=Codex Director",
          "-c",
          "user.email=codex-director@local",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          `chore(codex-director): apply task changes (${worktree.branchName})`,
        ]);
      }

      runGit(worktree.repoRoot, [
        "-c",
        "user.name=Codex Director",
        "-c",
        "user.email=codex-director@local",
        "-c",
        "commit.gpgsign=false",
        "merge",
        "--no-ff",
        worktree.branchName,
        "-m",
        `Merge ${worktree.branchName}`,
      ]);
      this.cleanupWorktreeFiles(worktree);
      worktree.status = "merged";
      return {
        ok: true,
        message: `Merged ${worktree.branchName} into ${worktree.baseRef} and cleaned up temporary worktree.`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Failed to merge worktree ${worktree.branchName}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  discardWorktree(worktree: WorktreeInfo): { ok: boolean; message: string } {
    if (worktree.status === "discarded") {
      return { ok: true, message: "Worktree already discarded." };
    }
    try {
      this.cleanupWorktreeFiles(worktree);
      worktree.status = "discarded";
      return {
        ok: true,
        message: `Discarded worktree and deleted temporary branch ${worktree.branchName}.`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `Failed to discard worktree: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private cleanupWorktreeFiles(worktree: WorktreeInfo): void {
    try {
      runGit(worktree.repoRoot, ["worktree", "remove", "--force", worktree.worktreePath]);
    } catch {
      if (existsSync(worktree.worktreePath)) {
        rmSync(worktree.worktreePath, { recursive: true, force: true });
      }
      try {
        runGit(worktree.repoRoot, ["worktree", "prune"]);
      } catch {
        // ignore
      }
    }
    try {
      runGit(worktree.repoRoot, ["branch", "-D", worktree.branchName]);
    } catch {
      // ignore if branch already gone
    }
  }

  collectDiffSummary(
    cwd: string,
    maxDiffChars = 48_000
  ): {
    isGitRepo: boolean;
    statusShort: string;
    diffStat: string;
    changedFiles: string[];
    unifiedDiff: string;
  } {
    if (!existsSync(cwd) || !this.isGitRepo(cwd)) {
      return {
        isGitRepo: false,
        statusShort: "(not a git repository)",
        diffStat: "",
        changedFiles: [],
        unifiedDiff: "",
      };
    }

    try {
      const statusShort = runGit(cwd, ["status", "--short", "-uall"]).trim();
      const changedFiles = statusShort
        ? statusShort
            .split(/\r?\n/)
            .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, "$1"))
            .filter(Boolean)
        : [];
      const diffStat = runGit(cwd, ["diff", "--stat"]).trim();
      const rawDiff = runGit(cwd, ["diff", "--unified=3"]).trim();
      return {
        isGitRepo: true,
        statusShort,
        diffStat,
        changedFiles,
        unifiedDiff: truncateText(rawDiff, maxDiffChars),
      };
    } catch (err) {
      return {
        isGitRepo: true,
        statusShort: `git diff failed: ${err instanceof Error ? err.message : String(err)}`,
        diffStat: "",
        changedFiles: [],
        unifiedDiff: "",
      };
    }
  }

  collectFileDiff(cwd: string, filePath: string, maxChars = 120_000): string {
    if (!existsSync(cwd) || !this.isGitRepo(cwd)) {
      return "(not a git repository)";
    }
    try {
      const diff = runGit(cwd, ["diff", "--unified=5", "--", filePath]).trim();
      if (diff) return truncateText(diff, maxChars);
      // Untracked file fallback
      const abs = path.resolve(cwd, filePath);
      if (existsSync(abs)) {
        const content = readFileSync(abs, "utf8");
        return truncateText(`--- /dev/null\n+++ b/${filePath}\n${content}`, maxChars);
      }
      return "(no diff for file)";
    } catch (err) {
      return `Unable to read diff: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
