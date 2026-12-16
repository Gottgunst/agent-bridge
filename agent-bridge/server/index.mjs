// MCP stdio server: exposes Codex CLI as planning, review and execution tools for the host agent,
// and serves the page of the session panel. The subagents of the plugin (agents/*.md) call these tools too,
// through the MCP connection of their parent session.
import { createInterface } from "node:readline";
import { listResources, readResource } from "./panel.mjs";
import { SERVER_INFO, callTool, listTools, onCancel, shutdown } from "./tools.mjs";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const INSTRUCTIONS =
  "Agent bridge: delegate planning (codex_plan) and code review (codex_review) read-only, " +
  "and execution (codex_run), a tool that writes: by default in a new git worktree on its own branch, " +
  "and in the project directory itself only when the user asked for that. " +
  "Each kind runs the provider it is routed to — Codex out of the box; codex_defaults and the panel change that per kind — " +
  "and a call can name its own: provider \"kimi\" or \"codex\", or the same-surface kimi_plan, kimi_review and " +
  "kimi_run, which hand the work to the Kimi Code CLI — handy to run two agents in parallel (one review each). " +
  "Kimi runs without the Codex OS sandbox, so its read-only jobs hold by instruction only. " +
  "codex_status shows both CLIs, the defaults and the models to choose from, codex_usage the remaining quota of both " +
  "plans; both cost no quota. " +
  "The user can also watch quota, defaults and jobs in the Agent Bridge panel of the session. " +
  "The plugin also ships the subagents codex-reviewer, codex-planner, codex-runner and codex-fixer (review plus " +
  "fixes) and their kimi-planner, kimi-reviewer, kimi-runner and kimi-fixer twins, which call the CLI, wait and " +
  "check the result in the background; hand them the whole task, because they cannot ask the user. " +
  "Calls take from about half a minute to several minutes. When a call returns with status pending, " +
  "wait for the job with codex_job. Call codex_status when a CLI is not found or not logged in.";

const log = (message) => process.stderr.write(`[agent-bridge] ${message}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const fail = (id, code, message, data) =>
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

async function handle(message) {
  const { id, method, params } = message ?? {};
  if (typeof method !== "string") {
    if (id !== undefined) fail(id, -32600, "Invalid Request");
    return;
  }
  // A message without an id is a notification: it is acted on and never answered.
  if (id === undefined) return onCancel(method, params);

  switch (method) {
    case "initialize":
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: listTools() } });
    case "resources/list":
      return send({ jsonrpc: "2.0", id, result: listResources() });
    case "resources/templates/list":
      return send({ jsonrpc: "2.0", id, result: { resourceTemplates: [] } });
    case "resources/read": {
      try {
        return send({ jsonrpc: "2.0", id, result: await readResource(params?.uri) });
      } catch (error) {
        if (typeof error?.code === "number") return fail(id, error.code, error.message);
        log(`resource read failed: ${error?.stack ?? error}`);
        return fail(id, -32603, "Internal error", { message: error?.message });
      }
    }
    case "tools/call": {
      try {
        const result = await callTool(params?.name, params?.arguments ?? {}, {
          requestId: id,
          progressToken: params?._meta?.progressToken,
          send,
        });
        return send({ jsonrpc: "2.0", id, result });
      } catch (error) {
        if (typeof error?.code === "number") return fail(id, error.code, error.message);
        log(`tool call failed: ${error?.stack ?? error}`);
        return fail(id, -32603, "Internal error", { message: error?.message });
      }
    }
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

// stdout carries protocol messages only; diagnostics go to stderr.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return; // An unreadable line has no id to answer to.
  }
  handle(message).catch((error) => log(`request handler crashed: ${error?.stack ?? error}`));
});
lines.on("close", () => {
  shutdown();
  process.exit(0);
});
process.on("uncaughtException", (error) => log(`uncaught exception: ${error?.stack ?? error}`));
