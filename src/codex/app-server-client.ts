import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import type {
  AskForApproval,
  CodexConfigSummary,
  JsonRpcId,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  ReasoningEffort,
  ResolvedCodexBinary,
  SandboxMode,
  UserInput,
} from "./protocol-types.js";
import { resolveCodexBinary } from "./binary-resolver.js";
import { CodexConfigWatcher } from "./config-watcher.js";
import { redactSecrets } from "./redact.js";

export interface AppServerClientOptions {
  binaryOverride?: string;
  extraArgs?: string[];
  configWatcher?: CodexConfigWatcher;
  requestTimeoutMs?: number;
  /**
   * Optional custom spawner used by unit tests to inject a mock JSON-RPC child process.
   */
  spawnProcess?: (
    binary: string,
    args: string[],
    env: NodeJS.ProcessEnv
  ) => ChildProcessWithoutNullStreams;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class CodexAppServerClient extends EventEmitter {
  private readonly options: AppServerClientOptions;
  readonly configWatcher: CodexConfigWatcher;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRpc>();
  private initialized = false;
  private startPromise: Promise<void> | null = null;
  private activeFingerprint: string | null = null;
  private resolvedBinary: ResolvedCodexBinary | null = null;
  private userAgent: string | null = null;
  private stderrTail = "";

  constructor(options: AppServerClientOptions = {}) {
    super();
    this.options = options;
    this.configWatcher = options.configWatcher ?? new CodexConfigWatcher();
  }

  getBinaryInfo(forceRefresh = false): ResolvedCodexBinary {
    if (!this.resolvedBinary || forceRefresh) {
      if (this.options.spawnProcess && this.options.binaryOverride) {
        this.resolvedBinary = {
          found: true,
          path: this.options.binaryOverride,
          source: "env",
          version: "mock-codex",
          supportsAppServer: true,
          error: null,
          installHint: null,
        };
      } else {
        this.resolvedBinary = resolveCodexBinary(this.options.binaryOverride);
      }
    }
    return this.resolvedBinary;
  }

  inspectConfig(): CodexConfigSummary {
    return this.configWatcher.inspect();
  }

  isRunning(): boolean {
    return Boolean(this.child && !this.child.killed && this.initialized);
  }

  getUserAgent(): string | null {
    return this.userAgent;
  }

  /**
   * Ensures codex app-server is running and reloads automatically if CC Switch
   * updated ~/.codex/config.toml or ~/.codex/auth.json while idle.
   */
  async ensureReady(hasActiveTasks = false): Promise<{ reloaded: boolean; config: CodexConfigSummary }> {
    const config = this.configWatcher.inspect();

    if (this.isRunning() && this.activeFingerprint && this.activeFingerprint !== config.fingerprint) {
      if (!hasActiveTasks) {
        await this.stop();
        await this.start(config);
        return { reloaded: true, config };
      }
    }

    if (!this.isRunning()) {
      await this.start(config);
      return { reloaded: false, config };
    }

    return { reloaded: false, config };
  }

  private async start(config: CodexConfigSummary): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal(config).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async startInternal(config: CodexConfigSummary): Promise<void> {
    const binary = this.getBinaryInfo(false);
    if (!binary.found || !binary.path) {
      throw new Error(
        `Codex CLI unavailable: ${binary.error ?? "not found"}. ${binary.installHint ?? ""}`
      );
    }

    const args = [
      "app-server",
      "--stdio",
      ...config.desktopNoiseFlags,
      ...(this.options.extraArgs ?? []),
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: config.codexHome,
      PYTHONUTF8: "1",
    };

    const child = this.options.spawnProcess
      ? this.options.spawnProcess(binary.path, args, env)
      : spawn(binary.path, args, {
          stdio: ["pipe", "pipe", "pipe"],
          env,
          windowsHide: true,
        });

    this.child = child;
    this.initialized = false;
    this.stderrTail = "";
    this.activeFingerprint = config.fingerprint;

    child.stderr.on("data", (chunk: Buffer) => {
      const text = redactSecrets(chunk.toString("utf8"));
      this.stderrTail = (this.stderrTail + text).slice(-4000);
    });

    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      const reason = `codex app-server exited (code=${String(code)}, signal=${String(signal)})`;
      this.cleanupPending(new Error(reason));
      this.initialized = false;
      this.child = null;
      this.rl?.close();
      this.rl = null;
      this.emit("exit", { code, signal, stderrTail: this.stderrTail });
    });

    child.on("error", (err) => {
      if (this.child !== child) return;
      this.cleanupPending(err);
      this.initialized = false;
      this.emit("processError", err);
    });

    this.rl = readline.createInterface({ input: child.stdout });
    this.rl.on("line", (line) => this.handleLine(line));

    const initResult = (await this.request("initialize", {
      clientInfo: {
        name: "codex-director",
        title: "Codex Director (Antigravity Plugin)",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    })) as { userAgent?: string } | undefined;

    this.userAgent = initResult?.userAgent ?? null;
    this.notify("initialized");
    this.initialized = true;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Case 1: JSON-RPC Response to our ClientRequest
    if (hasId && !hasMethod && ("result" in msg || "error" in msg)) {
      const response = msg as unknown as JsonRpcResponse;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if (response.error) {
        pending.reject(
          new Error(
            `${pending.method} failed (${response.error.code}): ${redactSecrets(response.error.message)}`
          )
        );
      } else {
        pending.resolve(response.result);
      }
      return;
    }

    // Case 2: Server-initiated JSON-RPC Request (e.g. approval prompt)
    if (hasId && hasMethod) {
      const req: JsonRpcRequest = {
        id: msg.id as JsonRpcId,
        method: msg.method as string,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
      };
      this.emit("serverRequest", req);
      return;
    }

    // Case 3: Server Notification
    if (hasMethod) {
      const notif: JsonRpcNotification = {
        method: msg.method as string,
        params: (msg.params as Record<string, unknown> | undefined) ?? {},
      };
      this.emit("notification", notif);
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error(`codex app-server is not running (cannot call ${method})`));
    }
    const id = this.nextId++;
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });

      const payload: JsonRpcRequest =
        params !== undefined
          ? { jsonrpc: "2.0", id, method, params }
          : { jsonrpc: "2.0", id, method };

      this.child!.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return;
    const payload: JsonRpcNotification =
      params !== undefined
        ? { jsonrpc: "2.0", method, params }
        : { jsonrpc: "2.0", method };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  respondToServerRequest(id: JsonRpcId, result: unknown): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      throw new Error("codex app-server is not running; cannot send approval response.");
    }
    const payload: JsonRpcResponse = { jsonrpc: "2.0", id, result };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  respondErrorToServerRequest(id: JsonRpcId, code: number, message: string): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return;
    const payload: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async threadStart(params: {
    cwd: string;
    sandbox: SandboxMode;
    approvalPolicy: AskForApproval;
    model?: string;
    ephemeral?: boolean;
    developerInstructions?: string;
  }): Promise<{
    threadId: string;
    model: string | null;
    modelProvider: string | null;
  }> {
    const res = (await this.request("thread/start", {
      cwd: params.cwd,
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      ...(params.model ? { model: params.model } : {}),
      ...(params.ephemeral !== undefined ? { ephemeral: params.ephemeral } : {}),
      ...(params.developerInstructions
        ? { developerInstructions: params.developerInstructions }
        : {}),
    })) as {
      thread?: { id?: string };
      model?: string;
      modelProvider?: string;
    };

    const threadId = res?.thread?.id;
    if (!threadId) {
      throw new Error("thread/start returned no thread.id");
    }
    return {
      threadId,
      model: res.model ?? null,
      modelProvider: res.modelProvider ?? null,
    };
  }

  async threadResume(params: {
    threadId: string;
    cwd?: string;
    sandbox?: SandboxMode;
    approvalPolicy?: AskForApproval;
    model?: string;
  }): Promise<{ threadId: string; model: string | null; modelProvider: string | null }> {
    const res = (await this.request("thread/resume", {
      threadId: params.threadId,
      excludeTurns: true,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.sandbox ? { sandbox: params.sandbox } : {}),
      ...(params.approvalPolicy ? { approvalPolicy: params.approvalPolicy } : {}),
      ...(params.model ? { model: params.model } : {}),
    })) as {
      thread?: { id?: string };
      model?: string;
      modelProvider?: string;
    };

    return {
      threadId: res?.thread?.id ?? params.threadId,
      model: res?.model ?? null,
      modelProvider: res?.modelProvider ?? null,
    };
  }

  async turnStart(params: {
    threadId: string;
    input: UserInput[];
    cwd?: string;
    model?: string;
    effort?: ReasoningEffort;
    approvalPolicy?: AskForApproval;
  }): Promise<{ turnId: string }> {
    const res = (await this.request("turn/start", {
      threadId: params.threadId,
      input: params.input,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.approvalPolicy ? { approvalPolicy: params.approvalPolicy } : {}),
    })) as { turn?: { id?: string } };

    const turnId = res?.turn?.id;
    if (!turnId) {
      throw new Error("turn/start returned no turn.id");
    }
    return { turnId };
  }

  async turnSteer(params: {
    threadId: string;
    expectedTurnId: string;
    input: UserInput[];
  }): Promise<unknown> {
    return this.request("turn/steer", {
      threadId: params.threadId,
      expectedTurnId: params.expectedTurnId,
      input: params.input,
    });
  }

  async turnInterrupt(params: { threadId: string; turnId: string }): Promise<unknown> {
    return this.request("turn/interrupt", {
      threadId: params.threadId,
      turnId: params.turnId,
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.rl?.close();
    this.rl = null;
    this.cleanupPending(new Error("codex app-server stopped"));

    if (!child) return;

    const pid = child.pid;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    // Ensure full process-tree cleanup on Windows so child pipes never keep Node alive
    if (process.platform === "win32" && pid) {
      try {
        execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 3000,
          windowsHide: true,
        });
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }

    child.stdout.destroy();
    child.stderr.destroy();
  }

  private cleanupPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
