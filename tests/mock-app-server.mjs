import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });

let threadSeq = 1;
let turnSeq = 1;
let serverReqSeq = 9000;
const activeTurns = new Map();
const pendingApprovals = new Map();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to server-initiated approval request
  if ("id" in msg && !msg.method && pendingApprovals.has(msg.id)) {
    const handler = pendingApprovals.get(msg.id);
    pendingApprovals.delete(msg.id);
    handler(msg.result);
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    respond(id, { userAgent: "mock-codex-app-server/0.180.0" });
    return;
  }

  if (method === "initialized") {
    return;
  }

  if (method === "thread/start") {
    const threadId = `thr_mock_${threadSeq++}`;
    respond(id, {
      thread: { id: threadId },
      model: params.model ?? "gpt-5.4-codex",
      modelProvider: "custom",
    });
    notify("thread/started", { threadId });
    return;
  }

  if (method === "thread/resume") {
    respond(id, {
      thread: { id: params.threadId },
      model: params.model ?? "gpt-5.4-codex",
      modelProvider: "custom",
    });
    return;
  }

  if (method === "turn/start") {
    const threadId = params.threadId;
    const turnId = `turn_mock_${turnSeq++}`;
    const textInput = (params.input ?? [])
      .filter((i) => i.type === "text")
      .map((i) => i.text)
      .join("\n");
    const hasImage = (params.input ?? []).some((i) => i.type === "localImage");

    respond(id, { turn: { id: turnId, status: "inProgress" } });
    notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });

    const state = {
      threadId,
      turnId,
      steered: [],
      interrupted: false,
      timers: [],
    };
    activeTurns.set(turnId, state);

    const schedule = (ms, fn) => {
      const t = setTimeout(() => {
        if (!state.interrupted) fn();
      }, ms);
      state.timers.push(t);
    };

    if (textInput.includes("SIMULATE_MODEL_NOT_FOUND")) {
      schedule(30, () => {
        notify("error", {
          threadId,
          turnId,
          error: {
            message: "Model gpt-5.6-sol is not configured for this relay group",
            codexErrorInfo: "modelNotFound",
          },
        });
        notify("turn/completed", {
          threadId,
          turn: {
            id: turnId,
            status: "failed",
            durationMs: 35,
            error: {
              message: "Model gpt-5.6-sol is not configured for this relay group",
              codexErrorInfo: "modelNotFound",
            },
          },
        });
        activeTurns.delete(turnId);
      });
      return;
    }

    if (hasImage && textInput.includes("SIMULATE_IMAGE_UNSUPPORTED")) {
      schedule(30, () => {
        notify("turn/completed", {
          threadId,
          turn: {
            id: turnId,
            status: "failed",
            durationMs: 30,
            error: {
              message: "Upstream relay does not support image input blocks",
              codexErrorInfo: "badRequest",
            },
          },
        });
        activeTurns.delete(turnId);
      });
      return;
    }

    if (textInput.includes("SIMULATE_APPROVAL")) {
      schedule(30, () => {
        const rpcId = serverReqSeq++;
        pendingApprovals.set(rpcId, (res) => {
          const decision = res?.decision ?? "decline";
          notify("item/completed", {
            threadId,
            turnId,
            completedAtMs: Date.now(),
            item: {
              type: "agentMessage",
              id: "msg_apr",
              text: `Approval handled with decision=${decision}`,
            },
          });
          notify("turn/completed", {
            threadId,
            turn: { id: turnId, status: "completed", durationMs: 90, error: null },
          });
          activeTurns.delete(turnId);
        });
        send({
          jsonrpc: "2.0",
          id: rpcId,
          method: "item/commandExecution/requestApproval",
          params: {
            kind: "command",
            threadId,
            turnId,
            itemId: "item_cmd_1",
            startedAtMs: Date.now(),
            command: "npm run deploy-check",
            cwd: params.cwd ?? process.cwd(),
            reason: "Needs approval to execute external verification command",
          },
        });
      });
      return;
    }

    if (textInput.includes("SIMULATE_SLOW")) {
      schedule(30, () => {
        notify("item/started", {
          threadId,
          turnId,
          item: { type: "commandExecution", id: "cmd_slow", command: "npm test" },
        });
      });
      schedule(2500, () => {
        const note =
          state.steered.length > 0
            ? `Steered notes: ${state.steered.join(" | ")}`
            : "Finished slow run";
        notify("item/completed", {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: { type: "agentMessage", id: "msg_slow", text: note },
        });
        notify("turn/completed", {
          threadId,
          turn: { id: turnId, status: "completed", durationMs: 2500, error: null },
        });
        activeTurns.delete(turnId);
      });
      return;
    }

    // Default fast success flow
    schedule(25, () => {
      notify("item/agentMessage/delta", {
        threadId,
        turnId,
        itemId: "msg_1",
        delta: "Mock Codex ",
      });
      notify("item/completed", {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "fileChange",
          id: "fc_1",
          changes: [{ path: "src/example.ts" }],
          status: "completed",
        },
      });
      notify("thread/tokenUsage/updated", {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        },
      });
      notify("item/completed", {
        threadId,
        turnId,
        completedAtMs: Date.now(),
        item: {
          type: "agentMessage",
          id: "msg_1",
          text: `Mock Codex completed: ${textInput.slice(0, 60)}`,
        },
      });
      notify("turn/completed", {
        threadId,
        turn: { id: turnId, status: "completed", durationMs: 42, error: null },
      });
      activeTurns.delete(turnId);
    });
    return;
  }

  if (method === "turn/steer") {
    const state = activeTurns.get(params.expectedTurnId);
    if (!state) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "No active turn matching expectedTurnId" },
      });
      return;
    }
    const steeredText = (params.input ?? [])
      .filter((i) => i.type === "text")
      .map((i) => i.text)
      .join(" ");
    state.steered.push(steeredText);
    respond(id, { ok: true });
    return;
  }

  if (method === "turn/interrupt") {
    const state = activeTurns.get(params.turnId);
    if (state) {
      state.interrupted = true;
      for (const t of state.timers) clearTimeout(t);
      activeTurns.delete(params.turnId);
      notify("turn/completed", {
        threadId: state.threadId,
        turn: { id: state.turnId, status: "interrupted", durationMs: 15, error: null },
      });
    }
    respond(id, { ok: true });
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Unknown mock method: ${method}` },
  });
});
