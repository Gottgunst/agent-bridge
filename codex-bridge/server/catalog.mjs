// Facts about the Codex account that cost no model quota: the model catalog, the plan usage and the
// Codex defaults. The first two come from `codex app-server`, the JSON-RPC interface the Codex apps use.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { killTree } from "./codex.mjs";

const ANSWER_TIMEOUT_MS = 10_000;
const PAGE_LIMIT = 100;

/** Opens `codex app-server`, asks the given [method, params] pairs in order, and closes it again. */
export function askAppServer(launch, methods) {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, [...launch.args, "app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const waiting = new Map();
    let nextId = 1;
    let settled = false;

    // Closing stdin makes the server exit by itself; the process tree is the fallback for a server that does not.
    const done = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killTree(child);
      }, 1500).unref();
      settle(value);
    };
    const timer = setTimeout(
      () => done(reject, new Error(`codex app-server did not answer within ${ANSWER_TIMEOUT_MS / 1000} s`)),
      ANSWER_TIMEOUT_MS,
    );

    child.on("error", (error) => done(reject, error));
    child.on("exit", (code) => {
      done(reject, new Error(`codex app-server exited with code ${code} before answering`));
    });
    child.stdin.on("error", () => {
      // The server is already gone; the exit handler reports it.
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const pending = waiting.get(message.id);
      if (!pending) return; // Anything without a pending id is a notification of no interest here.
      waiting.delete(message.id);
      pending(message);
    });

    const request = (method, params) =>
      new Promise((settle) => {
        const id = nextId++;
        waiting.set(id, settle);
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });

    (async () => {
      await request("initialize", { clientInfo: { name: "codex-bridge", title: "Codex Bridge", version: "0" } });
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      const answers = {};
      for (const [method, params] of methods) {
        const message = await request(method, params);
        answers[method] = message.error
          ? { error: message.error.message ?? JSON.stringify(message.error) }
          : { result: message.result };
      }
      done(resolve, answers);
    })().catch((error) => done(reject, error));
  });
}

/** Every model the account can see, hidden ones included, with the reasoning efforts each one supports. */
export async function modelCatalog(launch) {
  const models = [];
  let cursor = null;
  do {
    const pageArguments = { limit: PAGE_LIMIT, includeHidden: true };
    if (cursor) pageArguments.cursor = cursor;
    const answers = await askAppServer(launch, [["model/list", pageArguments]]);
    const page = answers["model/list"];
    if (page.error) throw new Error(`model/list: ${page.error}`);
    for (const entry of page.result?.data ?? []) {
      models.push({
        id: entry.id,
        displayName: entry.displayName ?? entry.id,
        description: entry.description ?? "",
        hidden: Boolean(entry.hidden),
        isDefault: Boolean(entry.isDefault),
        defaultEffort: entry.defaultReasoningEffort,
        efforts: (entry.supportedReasoningEfforts ?? []).map((level) => level.reasoningEffort ?? level),
      });
    }
    cursor = page.result?.nextCursor ?? null;
  } while (cursor);
  return models;
}

/** Plan windows and, on request, token statistics of the ChatGPT account that Codex uses. */
export async function accountUsage(launch, { includeTokens = true } = {}) {
  const answers = await askAppServer(launch, [
    ["account/rateLimits/read", {}],
    ...(includeTokens ? [["account/usage/read", {}]] : []),
  ]);
  return {
    limits: answers["account/rateLimits/read"],
    tokens: includeTokens ? answers["account/usage/read"] : { error: "not requested" },
  };
}

/** The directory a saved Codex thread works in, or null when the thread is unknown to Codex. */
export async function threadDirectory(launch, threadId) {
  const answers = await askAppServer(launch, [["thread/read", { threadId, includeTurns: false }]]);
  const read = answers["thread/read"];
  return read.result?.thread?.cwd ?? null;
}

/** The model and reasoning effort set at the top of the Codex config, when they are set there at all. */
export async function codexDefaults(environment = process.env) {
  const home = environment.HOME || environment.USERPROFILE;
  const file = path.join(environment.CODEX_HOME || (home && path.join(home, ".codex")), "config.toml");
  try {
    const topLevel = (await readFile(file, "utf8")).split(/^\s*\[/m)[0];
    const pick = (key) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\r\\n]+)"`, "m").exec(topLevel)?.[1];
    return { file, model: pick("model"), effort: pick("model_reasoning_effort") };
  } catch {
    return { file, model: null, effort: null };
  }
}
