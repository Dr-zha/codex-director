import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CodexAppServerClient } from "../codex/app-server-client.js";
import type {
  ApprovalDecision,
  AskForApproval,
  DashboardStateSnapshot,
  JsonRpcNotification,
  JsonRpcRequest,
  PendingApproval,
  ReasoningEffort,
  SandboxMode,
  TaskRecord,
  TaskStatus,
  TimelineEvent,
  UserInput,
} from "../codex/protocol-types.js";
import { redactSecrets, truncateText } from "../codex/redact.js";
import { WorkspaceGuard } from "./workspace-guard.js";

const MAX_EVENTS_PER_TASK = 120;
const MAX_STORED_TASKS = 40;

export interface DispatchTaskInput {
  prompt: string;
  cwd: string;
  title?: string;
  threadId?: string;
  model?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: AskForApproval;
  reasoningEffort?: ReasoningEffort;
  localImages?: string[];
  useWorktree?: boolean;
}

export class CodexTaskManager extends EventEmitter {
  readonly client: CodexAppServerClient;
  readonly workspaceGuard: WorkspaceGuard;
  readonly stateFilePath: string;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly threadToLatestTask = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();

  constructor(client: CodexAppServerClient, dataDir: string) {
    super();
    this.client = client;
    this.workspaceGuard = new WorkspaceGuard(dataDir);
    this.stateFilePath = path.join(path.resolve(dataDir), "tasks.json");
    this.loadPersistedTasks();
    this.bindClientListeners();
  }

  private bindClientListeners(): void {
    this.client.on("notification", (notif: JsonRpcNotification) => {
      this.handleNotification(notif);
    });
    this.client.on("serverRequest", (req: JsonRpcRequest) => {
      this.handleServerRequest(req);
    });
    this.client.on("exit", () => {
      // Mark any in-flight tasks interrupted if codex app-server crashed unexpectedly
      for (const task of this.tasks.values()) {
        if (task.status === "running" || task.status === "waiting_approval") {
          task.status = "failed";
          task.errorMessage = "codex app-server exited unexpectedly while task was running.";
          task.completedAt = new Date().toISOString();
          task.updatedAt = task.completedAt;
          this.workspaceGuard.releaseLock(task.taskId);
          this.pushEvent(task, "error", "App server exited", task.errorMessage);
          this.emitUpdate(task.taskId);
        }
      }
      this.pendingApprovals.clear();
      this.persistTasks();
    });
  }

  hasActiveTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "running" || task.status === "waiting_approval" || task.status === "queued") {
        return true;
      }
    }
    return false;
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  async health(): Promise<{
    ready: boolean;
    reloaded: boolean;
    binary: ReturnType<CodexAppServerClient["getBinaryInfo"]>;
    config: ReturnType<CodexAppServerClient["inspectConfig"]>;
    userAgent: string | null;
    activeTasks: number;
    pendingApprovals: number;
    error: string | null;
  }> {
    const binary = this.client.getBinaryInfo(true);
    const config = this.client.inspectConfig();
    if (!binary.found) {
      return {
        ready: false,
        reloaded: false,
        binary,
        config,
        userAgent: null,
        activeTasks: this.countActiveTasks(),
        pendingApprovals: this.pendingApprovals.size,
        error: binary.error,
      };
    }

    try {
      const { reloaded } = await this.client.ensureReady(this.hasActiveTasks());
      return {
        ready: true,
        reloaded,
        binary,
        config,
        userAgent: this.client.getUserAgent(),
        activeTasks: this.countActiveTasks(),
        pendingApprovals: this.pendingApprovals.size,
        error: null,
      };
    } catch (err) {
      return {
        ready: false,
        reloaded: false,
        binary,
        config,
        userAgent: null,
        activeTasks: this.countActiveTasks(),
        pendingApprovals: this.pendingApprovals.size,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async dispatch(input: DispatchTaskInput): Promise<{
    taskId: string;
    threadId: string;
    turnId: string;
    status: TaskStatus;
    effectiveCwd: string;
    worktreeBranch: string | null;
    model: string | null;
    modelProvider: string | null;
    configReloaded: boolean;
    warnings: string[];
  }> {
    const resolvedCwd = path.resolve(input.cwd);
    if (!existsSync(resolvedCwd)) {
      throw new Error(`Workspace directory does not exist: ${resolvedCwd}`);
    }

    const { reloaded, config } = await this.client.ensureReady(this.hasActiveTasks());
    const warnings: string[] = [...config.warnings];

    const taskId = `cdx_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const sandbox: SandboxMode = input.sandbox ?? "workspace-write";
    const approvalPolicy: AskForApproval = input.approvalPolicy ?? "on-request";
    const explicitModel = input.model?.trim() || process.env.CODEX_DIRECTOR_MODEL?.trim() || undefined;
    const requestedImages = (input.localImages ?? []).filter((p) => p.trim().length > 0);

    for (const imgPath of requestedImages) {
      if (!existsSync(imgPath)) {
        throw new Error(`Referenced local image does not exist: ${imgPath}`);
      }
    }

    let worktree = null;
    let effectiveCwd = resolvedCwd;
    if (input.useWorktree) {
      worktree = this.workspaceGuard.createWorktree(taskId, resolvedCwd);
      effectiveCwd = worktree.worktreePath;
    }

    // Acquire write lock only for in-place writable tasks
    if (!worktree && sandbox !== "read-only") {
      this.workspaceGuard.acquireLock(taskId, effectiveCwd);
    }

    const now = new Date().toISOString();
    const title =
      input.title?.trim() ||
      truncateText(input.prompt.split(/\r?\n/)[0]?.trim() || "Codex Task", 72);

    const record: TaskRecord = {
      taskId,
      title,
      threadId: input.threadId ?? null,
      turnId: null,
      cwd: resolvedCwd,
      effectiveCwd,
      status: "queued",
      model: explicitModel ?? config.activeModel,
      modelProvider: config.modelProvider,
      sandbox,
      approvalPolicy,
      reasoningEffort: input.reasoningEffort ?? config.reasoningEffort,
      localImages: requestedImages,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      durationMs: null,
      promptPreview: truncateText(redactSecrets(input.prompt), 400),
      finalMessage: "",
      streamedMessageBuffer: "",
      errorMessage: null,
      errorCode: null,
      imageFallbackSuggested: false,
      tokenUsage: null,
      worktree,
      changedFiles: [],
      events: [],
      pendingApprovalIds: [],
    };

    this.tasks.set(taskId, record);

    try {
      const threadRes = input.threadId
        ? await this.client.threadResume({
            threadId: input.threadId,
            cwd: effectiveCwd,
            sandbox,
            approvalPolicy,
            model: explicitModel,
          })
        : await this.client.threadStart({
            cwd: effectiveCwd,
            sandbox,
            approvalPolicy,
            model: explicitModel,
          });

      record.threadId = threadRes.threadId;
      record.model = threadRes.model ?? record.model;
      record.modelProvider = threadRes.modelProvider ?? record.modelProvider;
      this.threadToLatestTask.set(threadRes.threadId, taskId);

      const userInputs = this.buildUserInputs(input.prompt, requestedImages);
      const turnRes = await this.client.turnStart({
        threadId: threadRes.threadId,
        input: userInputs,
        cwd: effectiveCwd,
        model: explicitModel,
        effort: input.reasoningEffort,
        approvalPolicy,
      });

      record.turnId = turnRes.turnId;
      record.status = "running";
      record.updatedAt = new Date().toISOString();
      this.pushEvent(
        record,
        "status",
        input.threadId ? "Resumed thread & started turn" : "Started Codex execution",
        `model=${record.model ?? "default"}, sandbox=${sandbox}${worktree ? `, worktree=${worktree.branchName}` : ""}`
      );
      this.persistTasks();
      this.emitUpdate(taskId);

      return {
        taskId,
        threadId: threadRes.threadId,
        turnId: turnRes.turnId,
        status: record.status,
        effectiveCwd,
        worktreeBranch: worktree?.branchName ?? null,
        model: record.model,
        modelProvider: record.modelProvider,
        configReloaded: reloaded,
        warnings,
      };
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      record.status = "failed";
      record.errorMessage = errMsg;
      record.completedAt = new Date().toISOString();
      record.updatedAt = record.completedAt;
      if (requestedImages.length > 0 && /image|vision|multimodal|unsupported/i.test(errMsg)) {
        record.imageFallbackSuggested = true;
      }
      this.workspaceGuard.releaseLock(taskId);
      this.pushEvent(record, "error", "Failed to start task", errMsg);
      this.persistTasks();
      this.emitUpdate(taskId);
      throw err;
    }
  }

  async wait(
    taskId: string,
    timeoutSeconds = 22
  ): Promise<{
    taskId: string;
    threadId: string | null;
    turnId: string | null;
    status: TaskStatus;
    elapsedMs: number;
    recentEvents: TimelineEvent[];
    pendingApprovals: Omit<PendingApproval, "rawParams">[];
    finalMessagePreview: string | null;
    errorMessage: string | null;
    errorCode: string | null;
    imageFallbackSuggested: boolean;
    availableCatalogModels?: string[];
  }> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }

    const clampedSec = Math.max(0, Math.min(timeoutSeconds, 25));

    if (clampedSec > 0 && task.status === "running") {
      await new Promise<void>((resolve) => {
        const onChange = (changedId: string) => {
          if (changedId !== taskId) return;
          const current = this.tasks.get(taskId);
          if (!current || current.status !== "running") {
            cleanup();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, clampedSec * 1000);
        const cleanup = () => {
          clearTimeout(timer);
          this.off("taskUpdate", onChange);
        };
        this.on("taskUpdate", onChange);
      });
    }

    const latest = this.tasks.get(taskId)!;
    const approvals = latest.pendingApprovalIds
      .map((id) => this.pendingApprovals.get(id))
      .filter((a): a is PendingApproval => Boolean(a))
      .map(({ rawParams: _raw, ...rest }) => rest);

    const elapsedMs =
      latest.durationMs ??
      Math.max(0, Date.now() - Date.parse(latest.createdAt));

    const result: {
      taskId: string;
      threadId: string | null;
      turnId: string | null;
      status: TaskStatus;
      elapsedMs: number;
      recentEvents: TimelineEvent[];
      pendingApprovals: Omit<PendingApproval, "rawParams">[];
      finalMessagePreview: string | null;
      errorMessage: string | null;
      errorCode: string | null;
      imageFallbackSuggested: boolean;
      availableCatalogModels?: string[];
    } = {
      taskId: latest.taskId,
      threadId: latest.threadId,
      turnId: latest.turnId,
      status: latest.status,
      elapsedMs,
      recentEvents: latest.events.slice(-8),
      pendingApprovals: approvals,
      finalMessagePreview:
        latest.status === "completed"
          ? truncateText(latest.finalMessage || latest.streamedMessageBuffer, 1500)
          : null,
      errorMessage: latest.errorMessage,
      errorCode: latest.errorCode,
      imageFallbackSuggested: latest.imageFallbackSuggested,
    };

    if (latest.errorCode === "modelNotFound") {
      const cfg = this.client.inspectConfig();
      if (cfg.availableModels.length > 0) {
        result.availableCatalogModels = cfg.availableModels;
      }
    }

    return result;
  }

  async steer(
    taskId: string,
    instruction: string,
    localImages: string[] = []
  ): Promise<{ ok: boolean; taskId: string; message: string }> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    if (!task.threadId || !task.turnId) {
      throw new Error(`Task ${taskId} does not have an active thread/turn to steer.`);
    }
    if (task.status !== "running" && task.status !== "waiting_approval") {
      throw new Error(`Task ${taskId} is ${task.status}; use codex_dispatch with thread_id to start a follow-up turn.`);
    }

    const inputs = this.buildUserInputs(instruction, localImages);
    await this.client.turnSteer({
      threadId: task.threadId,
      expectedTurnId: task.turnId,
      input: inputs,
    });

    this.pushEvent(task, "steer", "Director steered active turn", truncateText(redactSecrets(instruction), 240));
    this.persistTasks();
    this.emitUpdate(taskId);
    return {
      ok: true,
      taskId,
      message: "Steering instruction injected into active Codex turn.",
    };
  }

  approve(
    approvalId: string,
    decision: ApprovalDecision,
    userInputAnswers?: Record<string, { answers: string[] }>
  ): { ok: boolean; approvalId: string; taskId: string; decision: ApprovalDecision } {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) {
      throw new Error(`No pending approval found for approvalId="${approvalId}".`);
    }

    const responsePayload = this.buildApprovalResponse(pending, decision, userInputAnswers);
    this.client.respondToServerRequest(pending.rpcId, responsePayload);

    this.pendingApprovals.delete(approvalId);
    const task = this.tasks.get(pending.taskId);
    if (task) {
      task.pendingApprovalIds = task.pendingApprovalIds.filter((id) => id !== approvalId);
      if (task.pendingApprovalIds.length === 0 && task.status === "waiting_approval") {
        task.status = "running";
      }
      this.pushEvent(task, "approval", `Approval resolved (${decision})`, pending.summary);
      this.persistTasks();
      this.emitUpdate(task.taskId);
    }

    return {
      ok: true,
      approvalId,
      taskId: pending.taskId,
      decision,
    };
  }

  async interrupt(taskId: string): Promise<{ ok: boolean; taskId: string; status: TaskStatus }> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);

    if (task.threadId && task.turnId && (task.status === "running" || task.status === "waiting_approval")) {
      // Cancel any pending approvals on this task first so the server isn't blocked
      for (const approvalId of [...task.pendingApprovalIds]) {
        const pending = this.pendingApprovals.get(approvalId);
        if (pending) {
          try {
            this.client.respondToServerRequest(
              pending.rpcId,
              this.buildApprovalResponse(pending, "cancel")
            );
          } catch {
            // ignore
          }
          this.pendingApprovals.delete(approvalId);
        }
      }
      task.pendingApprovalIds = [];

      await this.client.turnInterrupt({
        threadId: task.threadId,
        turnId: task.turnId,
      });
    }

    task.status = "interrupted";
    task.completedAt = new Date().toISOString();
    task.updatedAt = task.completedAt;
    this.workspaceGuard.releaseLock(taskId);
    this.pushEvent(task, "status", "Interrupted by Director");
    this.persistTasks();
    this.emitUpdate(taskId);

    return { ok: true, taskId, status: task.status };
  }

  reviewPack(taskId: string, maxDiffChars = 36_000): {
    taskId: string;
    title: string;
    threadId: string | null;
    status: TaskStatus;
    cwd: string;
    effectiveCwd: string;
    model: string | null;
    modelProvider: string | null;
    durationMs: number | null;
    tokenUsage: TaskRecord["tokenUsage"];
    finalMessage: string;
    errorMessage: string | null;
    errorCode: string | null;
    imageFallbackSuggested: boolean;
    worktree: TaskRecord["worktree"];
    git: ReturnType<WorkspaceGuard["collectDiffSummary"]>;
    codexRecordedFiles: string[];
    recentEvents: TimelineEvent[];
  } {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);

    const git = this.workspaceGuard.collectDiffSummary(task.effectiveCwd, maxDiffChars);
    return {
      taskId: task.taskId,
      title: task.title,
      threadId: task.threadId,
      status: task.status,
      cwd: task.cwd,
      effectiveCwd: task.effectiveCwd,
      model: task.model,
      modelProvider: task.modelProvider,
      durationMs: task.durationMs,
      tokenUsage: task.tokenUsage,
      finalMessage: task.finalMessage || task.streamedMessageBuffer,
      errorMessage: task.errorMessage,
      errorCode: task.errorCode,
      imageFallbackSuggested: task.imageFallbackSuggested,
      worktree: task.worktree,
      git,
      codexRecordedFiles: task.changedFiles,
      recentEvents: task.events.slice(-20),
    };
  }

  manageWorktree(taskId: string, action: "merge" | "discard"): { ok: boolean; message: string } {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    if (!task.worktree) {
      return { ok: false, message: `Task ${taskId} did not use a git worktree.` };
    }
    const res =
      action === "merge"
        ? this.workspaceGuard.mergeWorktree(task.worktree)
        : this.workspaceGuard.discardWorktree(task.worktree);
    this.pushEvent(task, "status", `Worktree ${action}`, res.message);
    this.persistTasks();
    this.emitUpdate(taskId);
    return res;
  }

  getTaskFileDiff(taskId: string, filePath?: string): {
    taskId: string;
    effectiveCwd: string;
    changedFiles: string[];
    selectedFile: string | null;
    diff: string;
  } {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Unknown taskId: ${taskId}`);
    const summary = this.workspaceGuard.collectDiffSummary(task.effectiveCwd, 80_000);
    if (filePath) {
      return {
        taskId,
        effectiveCwd: task.effectiveCwd,
        changedFiles: summary.changedFiles,
        selectedFile: filePath,
        diff: this.workspaceGuard.collectFileDiff(task.effectiveCwd, filePath),
      };
    }
    return {
      taskId,
      effectiveCwd: task.effectiveCwd,
      changedFiles: summary.changedFiles,
      selectedFile: null,
      diff: summary.unifiedDiff || "(no unstaged git diff)",
    };
  }

  getDashboardSnapshot(): DashboardStateSnapshot {
    const orderedTasks = [...this.tasks.values()]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 25)
      .map(({ streamedMessageBuffer, ...rest }) => ({
        ...rest,
        finalMessage: truncateText(rest.finalMessage || streamedMessageBuffer, 8000),
      }));

    return {
      generatedAt: new Date().toISOString(),
      serverReady: this.client.isRunning(),
      binary: this.client.getBinaryInfo(false),
      config: this.client.inspectConfig(),
      activeLocks: this.workspaceGuard.getActiveLocks(),
      pendingApprovals: [...this.pendingApprovals.values()].map(
        ({ rawParams: _raw, ...rest }) => rest
      ),
      tasks: orderedTasks,
    };
  }

  private handleNotification(notif: JsonRpcNotification): void {
    const params = notif.params ?? {};
    const threadId = typeof params.threadId === "string" ? params.threadId : null;
    const task = threadId ? this.findTaskByThreadId(threadId) : undefined;
    if (!task) return;

    switch (notif.method) {
      case "item/agentMessage/delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) {
          task.streamedMessageBuffer += redactSecrets(delta);
          task.updatedAt = new Date().toISOString();
        }
        break;
      }
      case "item/reasoning/summaryTextDelta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta) {
          const last = task.events[task.events.length - 1];
          if (last && last.kind === "reasoning") {
            last.detail = truncateText((last.detail ?? "") + redactSecrets(delta), 600);
          } else {
            this.pushEvent(task, "reasoning", "Codex reasoning", redactSecrets(delta));
          }
        }
        break;
      }
      case "item/started": {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item) break;
        if (item.type === "commandExecution") {
          const cmd = typeof item.command === "string" ? redactSecrets(item.command) : "shell command";
          this.pushEvent(task, "command", "Running command", truncateText(cmd, 240));
          this.emitUpdate(task.taskId);
        } else if (item.type === "fileChange") {
          this.pushEvent(task, "file_change", "Applying file changes");
          this.emitUpdate(task.taskId);
        }
        break;
      }
      case "item/completed": {
        const item = params.item as Record<string, unknown> | undefined;
        if (!item) break;
        if (item.type === "agentMessage" && typeof item.text === "string") {
          task.finalMessage = redactSecrets(item.text);
          this.pushEvent(
            task,
            "agent_message",
            "Agent message",
            truncateText(task.finalMessage, 240)
          );
        } else if (item.type === "commandExecution") {
          const cmd = typeof item.command === "string" ? redactSecrets(item.command) : "command";
          const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
          this.pushEvent(
            task,
            "command",
            `Command finished (exit=${exitCode ?? "?"})`,
            truncateText(cmd, 200)
          );
        } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
          const paths: string[] = [];
          for (const ch of item.changes as Array<{ path?: unknown }>) {
            if (typeof ch?.path === "string") {
              paths.push(ch.path);
              if (!task.changedFiles.includes(ch.path)) {
                task.changedFiles.push(ch.path);
              }
            }
          }
          if (paths.length > 0) {
            this.pushEvent(task, "file_change", `Modified ${paths.length} file(s)`, paths.join(", "));
          }
        }
        this.emitUpdate(task.taskId);
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage as Record<string, unknown> | undefined;
        const total = (usage?.total ?? usage) as Record<string, unknown> | undefined;
        if (total) {
          task.tokenUsage = {
            inputTokens: typeof total.inputTokens === "number" ? total.inputTokens : undefined,
            cachedInputTokens:
              typeof total.cachedInputTokens === "number" ? total.cachedInputTokens : undefined,
            outputTokens: typeof total.outputTokens === "number" ? total.outputTokens : undefined,
            reasoningOutputTokens:
              typeof total.reasoningOutputTokens === "number"
                ? total.reasoningOutputTokens
                : undefined,
            totalTokens: typeof total.totalTokens === "number" ? total.totalTokens : undefined,
          };
        }
        break;
      }
      case "warning": {
        const msg = typeof params.message === "string" ? redactSecrets(params.message) : "Codex warning";
        this.pushEvent(task, "warning", "Warning", truncateText(msg, 300));
        this.emitUpdate(task.taskId);
        break;
      }
      case "error": {
        const errObj = (params.error ?? params) as Record<string, unknown>;
        const msg = typeof errObj.message === "string" ? redactSecrets(errObj.message) : "Codex error";
        const code = typeof errObj.codexErrorInfo === "string" ? errObj.codexErrorInfo : null;
        if (code) task.errorCode = code;
        this.pushEvent(task, "error", code ? `Error (${code})` : "Error", truncateText(msg, 320));
        this.emitUpdate(task.taskId);
        break;
      }
      case "turn/completed": {
        const turn = (params.turn ?? {}) as Record<string, unknown>;
        const statusRaw = typeof turn.status === "string" ? turn.status : "completed";
        const turnErr = (turn.error ?? null) as Record<string, unknown> | null;
        const errMsg =
          typeof turnErr?.message === "string" ? redactSecrets(turnErr.message) : null;
        const errCode =
          typeof turnErr?.codexErrorInfo === "string" ? turnErr.codexErrorInfo : task.errorCode;

        if (statusRaw === "failed" || errMsg) {
          task.status = "failed";
          task.errorMessage = errMsg ?? "Codex turn failed.";
          task.errorCode = errCode;
          if (
            task.localImages.length > 0 &&
            /image|vision|multimodal|unsupported/i.test(task.errorMessage)
          ) {
            task.imageFallbackSuggested = true;
          }
          this.pushEvent(task, "error", "Turn failed", truncateText(task.errorMessage, 320));
        } else if (statusRaw === "interrupted") {
          task.status = "interrupted";
          this.pushEvent(task, "status", "Turn interrupted");
        } else {
          task.status = "completed";
          if (!task.finalMessage && task.streamedMessageBuffer) {
            task.finalMessage = task.streamedMessageBuffer;
          }
          this.pushEvent(task, "status", "Turn completed");
        }

        task.completedAt = new Date().toISOString();
        task.updatedAt = task.completedAt;
        task.durationMs =
          typeof turn.durationMs === "number"
            ? turn.durationMs
            : Math.max(0, Date.now() - Date.parse(task.createdAt));

        // Clear any leftover approvals tied to this task and release write lock
        for (const approvalId of task.pendingApprovalIds) {
          this.pendingApprovals.delete(approvalId);
        }
        task.pendingApprovalIds = [];
        this.workspaceGuard.releaseLock(task.taskId);
        this.persistTasks();
        this.emitUpdate(task.taskId);
        break;
      }
      default:
        break;
    }
  }

  private handleServerRequest(req: JsonRpcRequest): void {
    const params = req.params ?? {};
    const supportedApprovalMethods = new Set<PendingApproval["method"]>([
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/permissions/requestApproval",
      "execCommandApproval",
      "applyPatchApproval",
      "item/tool/requestUserInput",
    ]);

    if (!supportedApprovalMethods.has(req.method as PendingApproval["method"])) {
      // Gracefully reject unsupported client-side callbacks so app-server never hangs
      this.client.respondErrorToServerRequest(
        req.id,
        -32601,
        `Method ${req.method} is not handled by codex-director`
      );
      return;
    }

    const threadId =
      typeof params.threadId === "string"
        ? params.threadId
        : typeof params.conversationId === "string"
          ? params.conversationId
          : "";
    const turnId = typeof params.turnId === "string" ? params.turnId : "";
    const task = this.findTaskByThreadId(threadId);
    if (!task) {
      this.client.respondToServerRequest(req.id, { decision: "decline" });
      return;
    }

    const approvalId = `apr_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const command =
      typeof params.command === "string"
        ? redactSecrets(params.command)
        : Array.isArray(params.command)
          ? redactSecrets(params.command.map(String).join(" "))
          : null;
    const reason = typeof params.reason === "string" ? redactSecrets(params.reason) : null;
    const cwd = typeof params.cwd === "string" ? params.cwd : null;
    const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot : null;

    let summary = req.method;
    if (command) {
      summary = `Run command: ${truncateText(command, 180)}`;
    } else if (grantRoot) {
      summary = `Allow file writes under: ${grantRoot}`;
    } else if (reason) {
      summary = truncateText(reason, 180);
    } else if (req.method === "item/fileChange/requestApproval") {
      summary = "Approve file changes outside default write scope";
    } else if (req.method === "item/permissions/requestApproval") {
      summary = "Approve elevated permissions request";
    } else if (req.method === "item/tool/requestUserInput") {
      summary = "Codex tool requested structured user input";
    }

    const pending: PendingApproval = {
      approvalId,
      rpcId: req.id,
      taskId: task.taskId,
      threadId,
      turnId,
      method: req.method as PendingApproval["method"],
      summary,
      command,
      cwd,
      reason,
      grantRoot,
      createdAt: new Date().toISOString(),
      rawParams: params,
    };

    this.pendingApprovals.set(approvalId, pending);
    task.pendingApprovalIds.push(approvalId);
    task.status = "waiting_approval";
    task.updatedAt = new Date().toISOString();
    this.pushEvent(task, "approval", "Approval required", summary);
    this.persistTasks();
    this.emitUpdate(task.taskId);
  }

  private buildApprovalResponse(
    pending: PendingApproval,
    decision: ApprovalDecision,
    userInputAnswers?: Record<string, { answers: string[] }>
  ): unknown {
    if (pending.method === "item/permissions/requestApproval") {
      const requested = pending.rawParams.permissions ?? {};
      const granted = decision === "accept" || decision === "acceptForSession" ? requested : {};
      return {
        permissions: granted,
        scope: decision === "acceptForSession" ? "session" : "turn",
      };
    }

    if (pending.method === "item/tool/requestUserInput") {
      return {
        answers: userInputAnswers ?? {},
      };
    }

    if (pending.method === "execCommandApproval" || pending.method === "applyPatchApproval") {
      const legacyDecision =
        decision === "accept"
          ? "approved"
          : decision === "acceptForSession"
            ? "approved_for_session"
            : decision === "cancel"
              ? "abort"
              : "denied";
      return { decision: legacyDecision };
    }

    // Standard v2 item/commandExecution/requestApproval and item/fileChange/requestApproval
    return { decision };
  }

  private buildUserInputs(prompt: string, localImages: string[]): UserInput[] {
    const inputs: UserInput[] = [
      {
        type: "text",
        text: prompt,
        text_elements: [],
      },
    ];
    for (const img of localImages) {
      inputs.push({
        type: "localImage",
        path: path.resolve(img),
        detail: "auto",
      });
    }
    return inputs;
  }

  private findTaskByThreadId(threadId: string): TaskRecord | undefined {
    const taskId = this.threadToLatestTask.get(threadId);
    if (taskId) return this.tasks.get(taskId);
    for (const task of this.tasks.values()) {
      if (task.threadId === threadId) return task;
    }
    return undefined;
  }

  private pushEvent(
    task: TaskRecord,
    kind: TimelineEvent["kind"],
    title: string,
    detail?: string
  ): void {
    task.events.push({
      id: `evt_${randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
      kind,
      title,
      ...(detail ? { detail } : {}),
    });
    if (task.events.length > MAX_EVENTS_PER_TASK) {
      task.events.splice(0, task.events.length - MAX_EVENTS_PER_TASK);
    }
    task.updatedAt = new Date().toISOString();
  }

  private emitUpdate(taskId: string): void {
    this.emit("taskUpdate", taskId);
  }

  private countActiveTasks(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === "running" || task.status === "waiting_approval" || task.status === "queued") {
        count++;
      }
    }
    return count;
  }

  private loadPersistedTasks(): void {
    if (!existsSync(this.stateFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as TaskRecord[];
      if (!Array.isArray(raw)) return;
      for (const task of raw.slice(0, MAX_STORED_TASKS)) {
        if (!task?.taskId) continue;
        // Any task that was running before server restart is no longer live
        if (task.status === "running" || task.status === "waiting_approval" || task.status === "queued") {
          task.status = "interrupted";
          task.pendingApprovalIds = [];
          task.errorMessage = task.errorMessage ?? "MCP server restarted while task was in progress.";
        }
        this.tasks.set(task.taskId, task);
        if (task.threadId) {
          this.threadToLatestTask.set(task.threadId, task.taskId);
        }
      }
    } catch {
      // ignore corrupted historical cache
    }
  }

  private persistTasks(): void {
    try {
      mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const ordered = [...this.tasks.values()]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, MAX_STORED_TASKS);
      const tmp = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(ordered, null, 2), "utf8");
      renameSync(tmp, this.stateFilePath);
    } catch {
      // non-fatal persistence failure
    }
  }
}
