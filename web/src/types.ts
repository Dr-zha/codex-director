export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "interrupted";

export interface TimelineEvent {
  id: string;
  timestamp: string;
  kind:
    | "status"
    | "reasoning"
    | "command"
    | "file_change"
    | "agent_message"
    | "approval"
    | "steer"
    | "warning"
    | "error";
  title: string;
  detail?: string;
}

export interface PendingApprovalView {
  approvalId: string;
  taskId: string;
  threadId: string;
  turnId: string;
  method: string;
  summary: string;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
  grantRoot?: string | null;
  createdAt: string;
}

export interface WorktreeView {
  enabled: boolean;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  status: "active" | "merged" | "discarded";
}

export interface TaskView {
  taskId: string;
  title: string;
  threadId: string | null;
  turnId: string | null;
  cwd: string;
  effectiveCwd: string;
  status: TaskStatus;
  model: string | null;
  modelProvider: string | null;
  sandbox: string;
  reasoningEffort: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  promptPreview: string;
  finalMessage: string;
  errorMessage: string | null;
  errorCode: string | null;
  imageFallbackSuggested: boolean;
  tokenUsage: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  } | null;
  worktree: WorktreeView | null;
  changedFiles: string[];
  events: TimelineEvent[];
  pendingApprovalIds: string[];
}

export interface DashboardSnapshot {
  generatedAt: string;
  serverReady: boolean;
  binary: {
    found: boolean;
    source: string;
    version: string | null;
    error: string | null;
  };
  config: {
    ccSwitchDetected: boolean;
    authMode: string;
    modelProvider: string | null;
    activeModel: string | null;
    reasoningEffort: string | null;
    wireApi: string | null;
    endpointHost: string | null;
    availableModels: string[];
    desktopNoiseSuppressed: boolean;
    warnings: string[];
  };
  activeLocks: Array<{
    taskId: string;
    cwd: string;
    startedAt: string;
  }>;
  pendingApprovals: PendingApprovalView[];
  tasks: TaskView[];
}

export interface TaskDiffResponse {
  taskId: string;
  effectiveCwd: string;
  changedFiles: string[];
  selectedFile: string | null;
  diff: string;
}
