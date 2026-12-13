// Minimal MCP stdio client for the bridge tests. It speaks the same newline-delimited JSON-RPC as ZCode.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server/index.mjs", import.meta.url));

export async function connect({ onProgress = () => {}, env = {} } = {}) {
  const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const pending = new Map();
  let nextId = 1;
  const exited = new Promise((resolve) => child.on("exit", resolve));

  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) {
      if (message.method === "notifications/progress") onProgress(message.params);
      return;
    }
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else waiter.resolve(message.result);
  });

  // A server that dies before answering must not leave the test waiting.
  child.on("exit", (code) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`the bridge server exited with code ${code} before answering`));
    }
    pending.clear();
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const initialized = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "codex-bridge-test", version: "0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  // Without a progress token the server cannot keep a long call alive and returns a pending job early.
  const call = async (name, args = {}, { notifyProgress = true } = {}) => {
    const result = await request("tools/call", {
      name,
      arguments: args,
      ...(notifyProgress ? { _meta: { progressToken: 777 } } : {}),
    });
    const text = result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    return { isError: Boolean(result.isError), text, data: result.structuredContent };
  };

  return { initialized, request, call, exited, close: () => child.stdin.end() };
}

export const jobIdOf = (text) => /\(job (cb-\d+-[0-9a-f]+)\)/.exec(text)?.[1];
