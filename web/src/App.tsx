import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import type { DashboardSnapshot, TaskDiffResponse, TaskStatus, TaskView } from "./types";

const TogglePaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

function statusTone(status: TaskStatus): "ok" | "info" | "warn" | "danger" {
  switch (status) {
    case "completed":
      return "ok";
    case "running":
    case "queued":
      return "info";
    case "waiting_approval":
      return "warn";
    case "failed":
    case "interrupted":
      return "danger";
  }
}

function formatDuration(ms: number | null): string {
  if (ms === null || Number.isNaN(ms)) return "—";
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 100) / 10;
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m ${rem}s`;
}

function toFileUri(baseDir: string, relFile: string): string {
  const joined = relFile.match(/^[a-zA-Z]:[\\/]/) || relFile.startsWith("/")
    ? relFile
    : `${baseDir.replace(/[\\/]+$/, "")}/${relFile.replace(/^[\\/]+/, "")}`;
  const normalized = joined.replace(/\\/g, "/");
  return normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`;
}

export function App() {
  const appRef = useRef<McpApp | null>(null);
  const [connected, setConnected] = useState(false);
  const [canMessageHost, setCanMessageHost] = useState(false);
  const [canUpdateContext, setCanUpdateContext] = useState(false);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"timeline" | "diff" | "summary">("timeline");
  const [diffData, setDiffData] = useState<TaskDiffResponse | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const refreshState = useCallback(async () => {
    const app = appRef.current;
    if (!app) return;
    try {
      const res = await app.callServerTool({
        name: "app_get_dashboard_state",
        arguments: {},
      });
      const data = res.structuredContent as DashboardSnapshot | undefined;
      if (data) {
        setSnapshot(data);
        setSelectedTaskId((prev) => prev ?? data.tasks[0]?.taskId ?? null);
      }
    } catch {
      // Transient polling errors are ignored quietly
    }
  }, []);

  useEffect(() => {
    const app = new McpApp({ name: "Codex Studio", version: "0.1.0" }, {});
    appRef.current = app;

    // Register handlers BEFORE connect() per MCP Apps lifecycle rules
    app.ontoolresult = (result) => {
      const data = result.structuredContent as DashboardSnapshot | undefined;
      if (data && Array.isArray(data.tasks)) {
        setSnapshot(data);
        setSelectedTaskId((prev) => prev ?? data.tasks[0]?.taskId ?? null);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    let alive = true;
    app
      .connect()
      .then(() => {
        if (!alive) return;
        setConnected(true);
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

        const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
        setCanMessageHost(Boolean(caps?.message));
        setCanUpdateContext(Boolean(caps?.updateModelContext));
        void refreshState();
      })
      .catch(() => {
        // Standalone preview fallback
      });

    return () => {
      alive = false;
    };
  }, [refreshState]);

  // Adaptive polling: fast (2.5s) while a task is live, calm (8s) when idle
  const hasLiveTask = useMemo(
    () =>
      Boolean(
        snapshot?.tasks.some(
          (t) => t.status === "running" || t.status === "waiting_approval" || t.status === "queued"
        )
      ),
    [snapshot]
  );

  useEffect(() => {
    if (!connected) return;
    const intervalMs = hasLiveTask ? 2500 : 8000;
    const timer = setInterval(() => void refreshState(), intervalMs);
    return () => clearInterval(timer);
  }, [connected, hasLiveTask, refreshState]);

  const selectedTask: TaskView | null = useMemo(() => {
    if (!snapshot || snapshot.tasks.length === 0) return null;
    return (
      snapshot.tasks.find((t) => t.taskId === selectedTaskId) ??
      snapshot.tasks[0] ??
      null
    );
  }, [snapshot, selectedTaskId]);

  const loadDiff = useCallback(async (taskId: string, filePath?: string) => {
    const app = appRef.current;
    if (!app) return;
    setLoadingDiff(true);
    try {
      const res = await app.callServerTool({
        name: "app_get_task_diff",
        arguments: filePath ? { task_id: taskId, file_path: filePath } : { task_id: taskId },
      });
      const data = res.structuredContent as TaskDiffResponse | undefined;
      if (data) setDiffData(data);
    } catch (err) {
      showNotice(`Failed to load diff: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingDiff(false);
    }
  }, [showNotice]);

  useEffect(() => {
    if (activeTab === "diff" && selectedTask) {
      void loadDiff(selectedTask.taskId);
    }
  }, [activeTab, selectedTask?.taskId, loadDiff]);

  const handleApproval = async (
    approvalId: string,
    decision: "accept" | "acceptForSession" | "decline"
  ) => {
    const app = appRef.current;
    if (!app) return;
    setBusyAction(approvalId);
    try {
      await app.callServerTool({
        name: "app_decide_approval",
        arguments: { approval_id: approvalId, decision },
      });
      showNotice(`Approval ${decision === "decline" ? "declined" : "accepted"}.`);
      await refreshState();
    } catch (err) {
      showNotice(`Approval failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteer = async () => {
    const app = appRef.current;
    if (!app || !selectedTask || !steerText.trim()) return;
    setBusyAction("steer");
    try {
      await app.callServerTool({
        name: "app_steer_task",
        arguments: { task_id: selectedTask.taskId, instruction: steerText.trim() },
      });
      setSteerText("");
      showNotice("Live steering sent to Codex.");
      await refreshState();
    } catch (err) {
      showNotice(`Steer failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleInterrupt = async () => {
    const app = appRef.current;
    if (!app || !selectedTask) return;
    setBusyAction("interrupt");
    try {
      await app.callServerTool({
        name: "app_interrupt_task",
        arguments: { task_id: selectedTask.taskId },
      });
      showNotice("Interrupted active Codex turn.");
      await refreshState();
    } catch (err) {
      showNotice(`Interrupt failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleWorktree = async (action: "merge" | "discard") => {
    const app = appRef.current;
    if (!app || !selectedTask) return;
    setBusyAction(`wt_${action}`);
    try {
      const res = await app.callServerTool({
        name: "app_worktree_action",
        arguments: { task_id: selectedTask.taskId, action },
      });
      const structured = res.structuredContent as { message?: string } | undefined;
      showNotice(structured?.message ?? `Worktree ${action} completed.`);
      await refreshState();
    } catch (err) {
      showNotice(`Worktree action failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenFileInAntigravity = async (relFile: string) => {
    const app = appRef.current;
    if (!app || !selectedTask) return;
    const uri = toFileUri(selectedTask.effectiveCwd, relFile);
    try {
      const res = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        },
        TogglePaneResultSchema
      );
      if (res?.isError) {
        showNotice(`Could not open ${relFile} in side pane.`);
      }
    } catch {
      showNotice("Host does not support opening files in side pane on this view.");
    }
  };

  const handleAttachContextForGemini = async () => {
    const app = appRef.current;
    if (!app || !selectedTask || !canUpdateContext) return;
    const text = [
      `Codex Studio Context for task ${selectedTask.taskId} (${selectedTask.status}):`,
      `Title: ${selectedTask.title}`,
      `Thread: ${selectedTask.threadId ?? "n/a"}`,
      `Workspace: ${selectedTask.effectiveCwd}`,
      diffData?.selectedFile ? `Inspecting file: ${diffData.selectedFile}` : "",
      selectedTask.changedFiles.length > 0
        ? `Changed files: ${selectedTask.changedFiles.join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");

    await app.updateModelContext({
      content: [
        {
          type: "text",
          text,
          _meta: {
            "com.google.antigravity/ui": {
              label: `Codex: ${selectedTask.title.slice(0, 32)}`,
              description: `${selectedTask.status} · ${selectedTask.changedFiles.length} file(s)`,
            },
          },
        },
      ],
    });
    showNotice("Attached task context pill to your next message to Gemini.");
  };

  const handleAskGeminiReview = async () => {
    const app = appRef.current;
    if (!app || !selectedTask || !canMessageHost) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Please review Codex task ${selectedTask.taskId} ("${selectedTask.title}") for both code quality and visual/UX polish.`,
        },
      ],
    });
    showNotice("Requested Gemini review in conversation.");
  };

  const providerLabel = snapshot?.config.ccSwitchDetected
    ? `CC Switch · ${snapshot.config.modelProvider ?? "custom"}`
    : snapshot?.config.modelProvider ?? snapshot?.config.authMode ?? "Codex";

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <div className="brand-row">
          <div className="brand-mark" aria-hidden="true">✦&gt;_</div>
          <div>
            <div className="brand-title">Codex Studio</div>
            <div className="brand-sub">Gemini Director × Codex Executor</div>
          </div>
        </div>

        <div className="header-pills">
          <span className={`pill ${snapshot?.binary.found ? "ok" : "danger"}`}>
            <span className={`status-dot ${hasLiveTask ? "pulse" : ""}`} />
            {snapshot?.serverReady
              ? "App Server Online"
              : snapshot?.binary.found
                ? "Standby"
                : "Codex Missing"}
          </span>
          <span className="pill info">{providerLabel}</span>
          {snapshot?.config.activeModel && (
            <span className="pill">{snapshot.config.activeModel}</span>
          )}
          {snapshot && snapshot.activeLocks.length > 0 && (
            <span className="pill warn">Write Lock ({snapshot.activeLocks.length})</span>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => void refreshState()}
          >
            Refresh
          </button>
        </div>
      </header>

      {notice && <div className="toast" role="status">{notice}</div>}

      {snapshot?.config.warnings && snapshot.config.warnings.length > 0 && (
        <div className="banner warn">
          <div className="banner-title">Provider Configuration Notice</div>
          {snapshot.config.warnings.map((w, i) => (
            <div key={i}>{w}</div>
          ))}
        </div>
      )}

      {snapshot?.pendingApprovals && snapshot.pendingApprovals.length > 0 && (
        <section className="banner warn" aria-label="Pending Approvals">
          <div className="banner-title">
            <span>Action Required · {snapshot.pendingApprovals.length} Pending Approval(s)</span>
          </div>
          {snapshot.pendingApprovals.map((apr) => (
            <div key={apr.approvalId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div>{apr.summary}</div>
              {apr.command && <div className="code-inline">{apr.command}</div>}
              {apr.cwd && <div className="brand-sub">cwd: {apr.cwd}</div>}
              <div className="action-row">
                <button
                  type="button"
                  className="btn btn-success"
                  disabled={busyAction === apr.approvalId}
                  onClick={() => void handleApproval(apr.approvalId, "accept")}
                >
                  Allow Once
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busyAction === apr.approvalId}
                  onClick={() => void handleApproval(apr.approvalId, "acceptForSession")}
                >
                  Allow Session
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busyAction === apr.approvalId}
                  onClick={() => void handleApproval(apr.approvalId, "decline")}
                >
                  Decline
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {snapshot && snapshot.tasks.length > 0 && (
        <nav className="task-strip" aria-label="Codex Tasks">
          {snapshot.tasks.map((t) => (
            <button
              key={t.taskId}
              type="button"
              className={`task-chip ${selectedTask?.taskId === t.taskId ? "active" : ""}`}
              onClick={() => {
                setSelectedTaskId(t.taskId);
                setDiffData(null);
              }}
            >
              <div className="task-chip-title">{t.title}</div>
              <div className="task-chip-meta">
                <span className={`pill ${statusTone(t.status)}`}>{t.status}</span>
                <span>{formatDuration(t.durationMs)}</span>
              </div>
            </button>
          ))}
        </nav>
      )}

      <main className="workspace-card">
        {!selectedTask ? (
          <div className="empty-state">
            <div style={{ fontWeight: 650, fontSize: 14 }}>Studio Idle</div>
            <div>
              Talk naturally with Gemini in the chat. Under Smart Auto-Triage, heavy engineering
              tasks will appear here live with timelines, approvals, and diffs.
            </div>
            {snapshot?.config.availableModels && snapshot.config.availableModels.length > 0 && (
              <div className="brand-sub">
                Catalog models: {snapshot.config.availableModels.join(", ")}
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="card-top">
              <div>
                <h2 className="task-heading">{selectedTask.title}</h2>
                <div className="task-submeta">
                  {selectedTask.taskId} · {selectedTask.model ?? "default"} · {selectedTask.sandbox}
                  {selectedTask.reasoningEffort ? ` · effort:${selectedTask.reasoningEffort}` : ""}
                </div>
                <div className="task-submeta">{selectedTask.effectiveCwd}</div>
              </div>
              <div className="action-row">
                <span className={`pill ${statusTone(selectedTask.status)}`}>
                  {selectedTask.status}
                </span>
                {selectedTask.tokenUsage?.totalTokens !== undefined && (
                  <span className="pill">{selectedTask.tokenUsage.totalTokens.toLocaleString()} tok</span>
                )}
                {canUpdateContext && (
                  <button type="button" className="btn" onClick={() => void handleAttachContextForGemini()}>
                    Attach to Chat
                  </button>
                )}
                {canMessageHost && selectedTask.status === "completed" && (
                  <button type="button" className="btn btn-primary" onClick={() => void handleAskGeminiReview()}>
                    Ask Gemini to Review
                  </button>
                )}
              </div>
            </div>

            {selectedTask.worktree && selectedTask.worktree.status === "active" && (
              <div className="banner warn">
                <div className="banner-title">
                  <span>Isolated Git Worktree · {selectedTask.worktree.branchName}</span>
                  <div className="action-row">
                    <button
                      type="button"
                      className="btn btn-success"
                      disabled={busyAction === "wt_merge"}
                      onClick={() => void handleWorktree("merge")}
                    >
                      Merge to {selectedTask.worktree.baseRef}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busyAction === "wt_discard"}
                      onClick={() => void handleWorktree("discard")}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              </div>
            )}

            {selectedTask.errorMessage && (
              <div className="banner danger">
                <div className="banner-title">
                  Error {selectedTask.errorCode ? `(${selectedTask.errorCode})` : ""}
                </div>
                <div className="code-inline">{selectedTask.errorMessage}</div>
              </div>
            )}

            {(selectedTask.status === "running" || selectedTask.status === "waiting_approval") && (
              <div className="steer-bar">
                <input
                  type="text"
                  className="steer-input"
                  placeholder="Steer Codex live (e.g. keep existing CSS tokens, skip extra deps)..."
                  value={steerText}
                  onChange={(e) => setSteerText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && steerText.trim()) {
                      void handleSteer();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!steerText.trim() || busyAction === "steer"}
                  onClick={() => void handleSteer()}
                >
                  Steer
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busyAction === "interrupt"}
                  onClick={() => void handleInterrupt()}
                >
                  Stop
                </button>
              </div>
            )}

            <div className="tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "timeline"}
                className={`tab-btn ${activeTab === "timeline" ? "active" : ""}`}
                onClick={() => setActiveTab("timeline")}
              >
                Activity ({selectedTask.events.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "diff"}
                className={`tab-btn ${activeTab === "diff" ? "active" : ""}`}
                onClick={() => setActiveTab("diff")}
              >
                Diff Inspector ({selectedTask.changedFiles.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "summary"}
                className={`tab-btn ${activeTab === "summary" ? "active" : ""}`}
                onClick={() => setActiveTab("summary")}
              >
                Output Summary
              </button>
            </div>

            {activeTab === "timeline" && (
              <div className="timeline">
                {selectedTask.events.length === 0 ? (
                  <div className="brand-sub">Waiting for Codex events...</div>
                ) : (
                  [...selectedTask.events].reverse().map((evt) => (
                    <div key={evt.id} className="event-row">
                      <div className={`event-kind ${evt.kind}`}>{evt.kind.replace("_", " ")}</div>
                      <div>
                        <div className="event-title">{evt.title}</div>
                        {evt.detail && <div className="event-detail">{evt.detail}</div>}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === "diff" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="action-row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void loadDiff(selectedTask.taskId)}
                  >
                    {loadingDiff ? "Loading..." : "Refresh Diff"}
                  </button>
                  {diffData?.selectedFile && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleOpenFileInAntigravity(diffData.selectedFile!)}
                    >
                      Open in Editor
                    </button>
                  )}
                </div>

                {diffData && diffData.changedFiles.length > 0 && (
                  <div className="file-pills">
                    <button
                      type="button"
                      className={`file-pill ${!diffData.selectedFile ? "active" : ""}`}
                      onClick={() => void loadDiff(selectedTask.taskId)}
                    >
                      All Files
                    </button>
                    {diffData.changedFiles.map((file) => (
                      <button
                        key={file}
                        type="button"
                        className={`file-pill ${diffData.selectedFile === file ? "active" : ""}`}
                        onClick={() => void loadDiff(selectedTask.taskId, file)}
                      >
                        {file}
                      </button>
                    ))}
                  </div>
                )}

                <div className="diff-box">
                  {(diffData?.diff ?? "(click Refresh Diff to inspect workspace changes)")
                    .split("\n")
                    .map((line, idx) => {
                      const cls = line.startsWith("+") && !line.startsWith("+++")
                        ? "diff-line-add"
                        : line.startsWith("-") && !line.startsWith("---")
                          ? "diff-line-del"
                          : line.startsWith("@@")
                            ? "diff-line-hunk"
                            : "";
                      return (
                        <span key={idx} className={cls}>
                          {line}
                          {"\n"}
                        </span>
                      );
                    })}
                </div>
              </div>
            )}

            {activeTab === "summary" && (
              <div className="summary-prose">
                {selectedTask.finalMessage || "(Codex has not produced a final message yet.)"}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
