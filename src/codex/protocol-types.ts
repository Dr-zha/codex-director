export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc?: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc?: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc?: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type AskForApproval = "untrusted" | "on-request" | "never";

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | string;

export type UserInput =
  | { type: "text"; text: string; text_elements: unknown[] }
  | { type: "localImage"; path: string; detail?: "auto" | "low" | "high" }
  | { type: "image"; url: string; detail?: "auto" | "low" | "high" };

export interface ResolvedCodexBinary {
  found: boolean;
  path: string | null;
  source: "env" | "path" | "appx" | "desktop" | "vscode" | "none";
  version: string | null;
  supportsAppServer: boolean;
  error: string | null;
  installHint: string | null;
}

export type AuthModeSummary =
  | "third_party_relay"
  | "api_key"
  | "chatgpt_oauth"
  | "unconfigured";

export interface CodexConfigSummary {
  codexHome: string;
  configExists: boolean;
  authExists: boolean;
  ccSwitchDetected: boolean;
  authMode: AuthModeSummary;
  modelProvider: string | null;
  activeModel: string | null;
  reasoningEffort: string | null;
  wireApi: string | null;
  requiresOpenaiAuth: boolean | null;
  endpointHost: string | null;
  availableModels: string[];
  desktopNoiseFlags: string[];
  desktopNoiseSuppressed: boolean;
  warnings: string[];
  fingerprint: string;
}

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

export interface PendingApproval {
  approvalId: string;
  rpcId: JsonRpcId;
  taskId: string;
  threadId: string;
  turnId: string;
  method:
    | "item/commandExecution/requestApproval"
    | "item/fileChange/requestApproval"
    | "item/permissions/requestApproval"
    | "execCommandApproval"
    | "applyPatchApproval"
    | "item/tool/requestUserInput";
  summary: string;
  command?: string | null;
  cwd?: string | null;
  reason?: string | null;
  grantRoot?: string | null;
  createdAt: string;
  rawParams: Record<string, unknown>;
}

export interface TokenUsageSummary {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

export interface WorktreeInfo {
  enabled: boolean;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
  status: "active" | "merged" | "discarded";
}

export interface FileChangeSummary {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
}

export interface TaskRecord {
  taskId: string;
  title: string;
  threadId: string | null;
  turnId: string | null;
  cwd: string;
  effectiveCwd: string;
  status: TaskStatus;
  model: string | null;
  modelProvider: string | null;
  sandbox: SandboxMode;
  approvalPolicy: AskForApproval;
  reasoningEffort: string | null;
  localImages: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  promptPreview: string;
  finalMessage: string;
  streamedMessageBuffer: string;
  errorMessage: string | null;
  errorCode: string | null;
  imageFallbackSuggested: boolean;
  tokenUsage: TokenUsageSummary | null;
  worktree: WorktreeInfo | null;
  changedFiles: string[];
  events: TimelineEvent[];
  pendingApprovalIds: string[];
}

export interface WorkspaceLockEntry {
  taskId: string;
  cwd: string;
  normalizedCwd: string;
  startedAt: string;
  pid: number;
}

export interface DashboardStateSnapshot {
  generatedAt: string;
  serverReady: boolean;
  binary: ResolvedCodexBinary;
  config: CodexConfigSummary;
  activeLocks: WorkspaceLockEntry[];
  pendingApprovals: Omit<PendingApproval, "rawParams">[];
  tasks: Array<{
    taskId: string;
    title: string;
    threadId: string | null;
    turnId: string | null;
    cwd: string;
    effectiveCwd: string;
    status: TaskStatus;
    model: string | null;
    modelProvider: string | null;
    sandbox: SandboxMode;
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
    tokenUsage: TokenUsageSummary | null;
    worktree: WorktreeInfo | null;
    changedFiles: string[];
    events: TimelineEvent[];
    pendingApprovalIds: string[];
  }>;
}
