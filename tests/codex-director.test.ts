import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CodexAppServerClient } from "../src/codex/app-server-client.js";
import { CodexConfigWatcher } from "../src/codex/config-watcher.js";
import { redactSecrets, sanitizeEndpointLabel } from "../src/codex/redact.js";
import { evaluateWriteLock } from "../src/hooks/guard-hook.js";
import { CodexTaskManager } from "../src/orchestration/task-manager.js";
import { WorkspaceGuard } from "../src/orchestration/workspace-guard.js";
import { createCodexDirectorServer } from "../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER_SCRIPT = path.join(__dirname, "mock-app-server.mjs");

const tempDirs: string[] = [];
const activeClients: CodexAppServerClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockHarness(codexHome?: string) {
  const dataDir = makeTempDir("cd-data-");
  const workspaceDir = makeTempDir("cd-ws-");
  const effectiveCodexHome = codexHome ?? makeTempDir("cd-codex-home-");
  const watcher = new CodexConfigWatcher({
    codexHome: effectiveCodexHome,
    ccSwitchHome: path.join(effectiveCodexHome, "cc-switch-sim"),
  });
  let spawnCount = 0;

  const client = new CodexAppServerClient({
    binaryOverride: process.execPath,
    configWatcher: watcher,
    spawnProcess: (_binary, _args, env) => {
      spawnCount++;
      return spawn(process.execPath, [MOCK_SERVER_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
      });
    },
  });
  activeClients.push(client);

  const manager = new CodexTaskManager(client, dataDir);
  return {
    dataDir,
    workspaceDir,
    codexHome: effectiveCodexHome,
    client,
    manager,
    getSpawnCount: () => spawnCount,
  };
}

afterEach(async () => {
  while (activeClients.length > 0) {
    const c = activeClients.pop()!;
    await c.stop();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Secret redaction", () => {
  it("redacts API keys, bearer tokens, and secret key-value pairs", () => {
    const raw =
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 OPENAI_API_KEY="sk-proj-secret1234567890"';
    const clean = redactSecrets(raw);
    expect(clean).not.toContain("sk-proj-secret1234567890");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(clean).toContain("[REDACTED]");
  });

  it("keeps only scheme + host when sanitizing custom relay endpoints", () => {
    expect(sanitizeEndpointLabel("https://relay.example.com:9443/v1/secret-path?key=abc")).toBe(
      "https://relay.example.com:9443"
    );
  });
});

describe("CodexConfigWatcher (CC Switch & third-party relay)", () => {
  it("parses CC Switch config.toml, suppresses desktop noise, and detects config hot-reload", () => {
    const codexHome = makeTempDir("cd-cfg-");
    const ccSwitchHome = makeTempDir("cd-ccs-");
    const catalogPath = path.join(codexHome, "cc-switch-model-catalog.json");

    writeFileSync(
      catalogPath,
      JSON.stringify({ models: [{ slug: "gpt-5.4-codex" }, { slug: "DeepSeek-V4.1-Flash" }] }),
      "utf8"
    );
    writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'notify = ["C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex\\\\notify.exe"]',
        'model_provider = "custom"',
        'model = "gpt-5.4-codex"',
        'model_reasoning_effort = "high"',
        `model_catalog_json = '${catalogPath}'`,
        "",
        "[model_providers.custom]",
        'name = "custom"',
        'wire_api = "responses"',
        "requires_openai_auth = false",
        'base_url = "https://relay.example.com/v1"',
        "",
        "[mcp_servers.node_repl]",
        'command = "node_repl.exe"',
      ].join("\n"),
      "utf8"
    );

    const watcher = new CodexConfigWatcher({ codexHome, ccSwitchHome });
    const first = watcher.inspect();

    expect(first.ccSwitchDetected).toBe(true);
    expect(first.authMode).toBe("third_party_relay");
    expect(first.activeModel).toBe("gpt-5.4-codex");
    expect(first.wireApi).toBe("responses");
    expect(first.endpointHost).toBe("https://relay.example.com");
    expect(first.availableModels).toEqual(["gpt-5.4-codex", "DeepSeek-V4.1-Flash"]);
    expect(first.desktopNoiseSuppressed).toBe(true);
    expect(first.desktopNoiseFlags).toEqual([
      "-c",
      "notify=[]",
      "-c",
      "mcp_servers.node_repl.enabled=false",
    ]);
    expect(first.warnings).toEqual([]);

    // Simulate user switching to a legacy wire_api="chat" provider in CC Switch
    writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'model_provider = "legacy"',
        'model = "old-model"',
        "[model_providers.legacy]",
        'wire_api = "chat"',
        'base_url = "https://legacy.example.com/v1"',
      ].join("\n"),
      "utf8"
    );

    const second = watcher.inspect();
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(second.warnings.some((w) => w.includes('wire_api="chat"'))).toBe(true);
  });
});

describe("CodexTaskManager async orchestration", () => {
  it("dispatches non-blocking, completes via wait, collects reviewPack, and resumes thread", async () => {
    const { manager, workspaceDir } = createMockHarness();

    const started = await manager.dispatch({
      prompt: "Build modular utility",
      cwd: workspaceDir,
      title: "Build Utility",
    });

    expect(started.taskId).toMatch(/^cdx_/);
    expect(started.threadId).toBe("thr_mock_1");

    const done = await manager.wait(started.taskId, 5);
    expect(done.status).toBe("completed");
    expect(done.finalMessagePreview).toContain("Mock Codex completed");

    const pack = manager.reviewPack(started.taskId);
    expect(pack.codexRecordedFiles).toEqual(["src/example.ts"]);
    expect(pack.tokenUsage?.totalTokens).toBe(165);

    // Follow-up revision reuses the same threadId
    const rev = await manager.dispatch({
      prompt: "Polish edge cases",
      cwd: workspaceDir,
      threadId: started.threadId,
    });
    expect(rev.threadId).toBe(started.threadId);
    const revDone = await manager.wait(rev.taskId, 5);
    expect(revDone.status).toBe("completed");
  });

  it("pauses on approval requests, wakes wait immediately, and resumes after approve()", async () => {
    const { manager, workspaceDir } = createMockHarness();

    const started = await manager.dispatch({
      prompt: "SIMULATE_APPROVAL deploy check",
      cwd: workspaceDir,
    });

    const paused = await manager.wait(started.taskId, 5);
    expect(paused.status).toBe("waiting_approval");
    expect(paused.pendingApprovals).toHaveLength(1);
    expect(paused.pendingApprovals[0]?.command).toBe("npm run deploy-check");

    const approvalId = paused.pendingApprovals[0]!.approvalId;
    manager.approve(approvalId, "accept");

    const done = await manager.wait(started.taskId, 5);
    expect(done.status).toBe("completed");
    expect(done.finalMessagePreview).toContain("decision=accept");
  });

  it("supports live turn/steer and turn/interrupt while enforcing and releasing write lock", async () => {
    const { manager, workspaceDir, dataDir } = createMockHarness();

    const started = await manager.dispatch({
      prompt: "SIMULATE_SLOW long refactor",
      cwd: workspaceDir,
    });

    // Write lock should deny concurrent Gemini edits inside workspaceDir
    const blocked = evaluateWriteLock(
      {
        toolCall: { name: "edit_file", args: { Path: path.join(workspaceDir, "src", "app.ts") } },
        cwd: workspaceDir,
      },
      dataDir
    );
    expect(blocked.decision).toBe("deny");

    // Edits outside locked workspace remain allowed
    const allowedOutside = evaluateWriteLock(
      {
        toolCall: { name: "edit_file", args: { Path: path.join(os.tmpdir(), "unrelated.txt") } },
        cwd: os.tmpdir(),
      },
      dataDir
    );
    expect(allowedOutside.decision).toBe("allow");

    // Inject live steering mid-turn
    const steerRes = await manager.steer(started.taskId, "Keep existing CSS tokens untouched");
    expect(steerRes.ok).toBe(true);

    // Interrupt cleanly and verify write lock is released
    const stopRes = await manager.interrupt(started.taskId);
    expect(stopRes.status).toBe("interrupted");

    const unlocked = evaluateWriteLock(
      {
        toolCall: { name: "edit_file", args: { Path: path.join(workspaceDir, "src", "app.ts") } },
        cwd: workspaceDir,
      },
      dataDir
    );
    expect(unlocked.decision).toBe("allow");
  });

  it("reloads codex app-server automatically when CC Switch edits config.toml between tasks", async () => {
    const codexHome = makeTempDir("cd-hot-");
    writeFileSync(path.join(codexHome, "config.toml"), 'model = "model-a"\n', "utf8");
    const { manager, workspaceDir, getSpawnCount } = createMockHarness(codexHome);

    const t1 = await manager.dispatch({ prompt: "Task 1", cwd: workspaceDir });
    await manager.wait(t1.taskId, 5);
    expect(getSpawnCount()).toBe(1);

    // Simulate CC Switch rewriting config.toml
    writeFileSync(path.join(codexHome, "config.toml"), 'model = "model-b"\n', "utf8");

    const t2 = await manager.dispatch({ prompt: "Task 2", cwd: workspaceDir });
    expect(t2.configReloaded).toBe(true);
    expect(getSpawnCount()).toBe(2);
    await manager.wait(t2.taskId, 5);
  });

  it("surfaces modelNotFound catalog hints and imageFallbackSuggested on third-party relay errors", async () => {
    const codexHome = makeTempDir("cd-relay-err-");
    const catalogPath = path.join(codexHome, "cc-switch-model-catalog.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({ models: [{ slug: "gpt-5.4-codex" }, { slug: "qwen3.6-flash" }] }),
      "utf8"
    );
    writeFileSync(
      path.join(codexHome, "config.toml"),
      `model_catalog_json = '${catalogPath}'\n`,
      "utf8"
    );

    const { manager, workspaceDir } = createMockHarness(codexHome);
    const t1 = await manager.dispatch({
      prompt: "SIMULATE_MODEL_NOT_FOUND",
      cwd: workspaceDir,
    });
    const res1 = await manager.wait(t1.taskId, 5);
    expect(res1.status).toBe("failed");
    expect(res1.errorCode).toBe("modelNotFound");
    expect(res1.availableCatalogModels).toEqual(["gpt-5.4-codex", "qwen3.6-flash"]);

    const fakeImg = path.join(workspaceDir, "mockup.png");
    writeFileSync(fakeImg, "not-a-real-png", "utf8");
    const t2 = await manager.dispatch({
      prompt: "SIMULATE_IMAGE_UNSUPPORTED",
      cwd: workspaceDir,
      localImages: [fakeImg],
    });
    const res2 = await manager.wait(t2.taskId, 5);
    expect(res2.status).toBe("failed");
    expect(res2.imageFallbackSuggested).toBe(true);
  });
});

describe("WorkspaceGuard git worktree lifecycle", () => {
  it("creates, diffs, and merges an isolated git worktree cleanly", () => {
    const dataDir = makeTempDir("cd-wt-data-");
    const repoDir = makeTempDir("cd-wt-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(path.join(repoDir, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
      { cwd: repoDir, stdio: "ignore" }
    );

    const guard = new WorkspaceGuard(dataDir);
    const wt = guard.createWorktree("cdx_testwt01", repoDir);
    expect(wt.status).toBe("active");
    expect(wt.branchName).toBe("codex-director/cdx_testwt01");

    mkdirSync(path.join(wt.worktreePath, "src"), { recursive: true });
    writeFileSync(path.join(wt.worktreePath, "src", "feature.ts"), "export const ok = true;\n", "utf8");

    const diffSummary = guard.collectDiffSummary(wt.worktreePath);
    expect(diffSummary.isGitRepo).toBe(true);
    expect(diffSummary.changedFiles).toContain("src/feature.ts");

    const mergeRes = guard.mergeWorktree(wt);
    expect(mergeRes.ok).toBe(true);
    expect(wt.status).toBe("merged");

    const mainLog = execFileSync("git", ["log", "--oneline"], { cwd: repoDir, encoding: "utf8" });
    expect(mainLog).toContain("codex-director/cdx_testwt01");
  });
});

describe("MCP Server & Antigravity MCP App contract", () => {
  it("exposes model tools, app-only UI tools, Antigravity aux_pane metadata, and ui:// resource", async () => {
    const { manager } = createMockHarness();
    const server = createCodexDirectorServer(manager);
    const client = new Client({ name: "test-host", version: "0.1.0" }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name);
      expect(toolNames).toContain("codex_health");
      expect(toolNames).toContain("codex_dispatch");
      expect(toolNames).toContain("codex_wait");
      expect(toolNames).toContain("codex_steer");
      expect(toolNames).toContain("codex_approve");
      expect(toolNames).toContain("codex_interrupt");
      expect(toolNames).toContain("codex_review_pack");
      expect(toolNames).toContain("codex_worktree_action");
      expect(toolNames).toContain("open_codex_studio");
      expect(toolNames).toContain("app_get_dashboard_state");

      const studioTool = toolsRes.tools.find((t) => t.name === "open_codex_studio") as
        | { _meta?: Record<string, unknown> }
        | undefined;
      expect(studioTool?._meta?.ui).toEqual({
        resourceUri: "ui://codex-director/dashboard.html",
      });
      expect(studioTool?._meta?.["com.google.antigravity/ui"]).toEqual({
        entrypoints: [
          { type: "aux_pane", title: "Codex Studio" },
          { type: "global", title: "Codex Studio" },
        ],
      });

      const appTool = toolsRes.tools.find((t) => t.name === "app_get_dashboard_state") as
        | { _meta?: Record<string, unknown> }
        | undefined;
      expect(appTool?._meta?.ui).toEqual({ visibility: ["app"] });

      const resourcesRes = await client.listResources();
      expect(resourcesRes.resources).toHaveLength(1);
      expect(resourcesRes.resources[0]?.uri).toBe("ui://codex-director/dashboard.html");
      expect(resourcesRes.resources[0]?.mimeType).toBe("text/html;profile=mcp-app");

      const readRes = await client.readResource({ uri: "ui://codex-director/dashboard.html" });
      const firstContent = readRes.contents[0] as { text?: string; mimeType?: string } | undefined;
      expect(firstContent?.mimeType).toBe("text/html;profile=mcp-app");
      expect(firstContent?.text).toContain("<!doctype html>");

      // Calling open_codex_studio with empty {} entrypoint args succeeds
      const callRes = await client.callTool({ name: "open_codex_studio", arguments: {} });
      expect(callRes.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

