// A stand-in for the Kimi Code CLI that answers the bridge with plausible data and spends no Kimi quota.
// The tests point AGENT_BRIDGE_KIMI at a launcher that runs node with this file, so a process started with
// Kimi's arguments (--version, provider list, session list, prompt mode) behaves like Kimi Code CLI in stream-json mode.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const VERSION = "2.10.1-fake";

// The aliases and picker names from one Kimi Code login, plus an alias from a custom provider.
// The provider section is left out here; the bridge reads the models alone.
const CATALOG = {
  "kimi-code/kimi-for-coding": {
    provider: "managed:kimi-code",
    model: "kimi-for-coding",
    maxContextSize: 1048576,
    capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use", "dynamically_loaded_tools"],
    displayName: "K2.8 Preview",
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "max",
  },
  "kimi-code/kimi-for-coding-highspeed": {
    provider: "managed:kimi-code",
    model: "kimi-for-coding-highspeed",
    maxContextSize: 262144,
    capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use"],
    displayName: "K2.7 Code Highspeed",
  },
  "kimi-code/k3": {
    provider: "managed:kimi-code",
    model: "k3",
    maxContextSize: 1048576,
    capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use", "dynamically_loaded_tools"],
    displayName: "K3 (Retiring Dec 18)",
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "high",
  },
  "kimi-code/k3-256k": {
    provider: "managed:kimi-code",
    model: "k3-256k",
    maxContextSize: 262144,
    capabilities: ["thinking", "always_thinking", "image_in", "tool_use", "dynamically_loaded_tools"],
    displayName: "K3-256k (Retiring Dec 18)",
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "high",
  },
  "kimi-code/k3.1-pro": {
    provider: "managed:kimi-code",
    model: "k3.1-pro",
    maxContextSize: 1048576,
    capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use", "dynamically_loaded_tools"],
    displayName: "K3.1 Pro",
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "high",
  },
  "kimi-code/k3.1-pro-highspeed": {
    provider: "managed:kimi-code",
    model: "k3.1-pro-highspeed",
    maxContextSize: 1048576,
    capabilities: ["thinking", "always_thinking", "image_in", "video_in", "tool_use", "dynamically_loaded_tools"],
    displayName: "K3.1 Pro Highspeed 2x Usage Cost",
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "high",
  },
  "gpt-stand-alias": {
    provider: "stand",
    model: "stand-model",
    displayName: "Stand model",
    supportEfforts: ["low", "high", "max"],
  },
};

await standIn(process.argv.slice(2));

async function standIn(argv) {
  const out = (text) => process.stdout.write(`${text}\n`);
  const err = (text) => process.stderr.write(`${text}\n`);
  const option = (names) => {
    for (const name of names) {
      const at = argv.indexOf(name);
      if (at !== -1 && at + 1 < argv.length) return argv[at + 1];
    }
    return null;
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // --- kimi --version ------------------------------------------------------------------------------------------

  if (argv[0] === "--version" || argv[0] === "-V") {
    out(VERSION);
    return;
  }

  // --- kimi login: with a stored refresh token the real CLI only renews the access token ------------------

  if (argv[0] === "login") {
    const home = process.env.FAKE_KIMI_HOME;
    // Every call goes on record, so a test can tell a renewal from a reading that needed none.
    if (home && existsSync(home)) appendFileSync(path.join(home, "logins.log"), `login ${process.env.FAKE_KIMI_LOGIN ?? "renew"}\n`);
    const mode = process.env.FAKE_KIMI_LOGIN ?? "renew";
    if (mode === "fail") {
      err("Login failed: Token refresh unauthorized.");
      process.exitCode = 1;
      return;
    }
    if (mode === "device") {
      // What the real CLI prints right before it opens the login page, after which it waits for the user.
      err("Opening browser for Kimi device login: https://kimi.invalid/device?user_code=FAKE-CODE");
      await sleep(60_000);
      return;
    }
    const credential = process.env.FAKE_KIMI_CREDENTIAL;
    if (credential && existsSync(credential)) {
      const stored = JSON.parse(readFileSync(credential, "utf8"));
      writeFileSync(credential, JSON.stringify({ ...stored, access_token: "renewed-token", expires_at: Math.round((Date.now() + 900_000) / 1000) }));
    }
    err("Logged in to managed:kimi-code.");
    return;
  }

  // --- kimi provider list --json: the model aliases of the CLI's own config ----------------------------------

  if (argv[0] === "provider" && argv[1] === "list") {
    // Every call goes on record, so a test can tell a reading that asked the CLI from one that did not.
    if (process.env.FAKE_KIMI_HOME && existsSync(process.env.FAKE_KIMI_HOME)) {
      appendFileSync(path.join(process.env.FAKE_KIMI_HOME, "provider-list.log"), "list\n");
    }
    // What a CLI too old for the command answers.
    if (process.env.FAKE_KIMI_NO_PROVIDER_LIST) {
      err("error: unknown command 'provider'");
      process.exitCode = 1;
      return;
    }
    // FAKE_KIMI_CATALOG_FAIL names a file whose presence fails the reading, the way a CLI that is down does.
    if (process.env.FAKE_KIMI_CATALOG_FAIL && existsSync(process.env.FAKE_KIMI_CATALOG_FAIL)) {
      err("error: the config could not be read");
      process.exitCode = 1;
      return;
    }
    if (!argv.includes("--json")) {
      err("kimi fake: only provider list --json is implemented.");
      process.exitCode = 1;
      return;
    }
    if (process.env.FAKE_KIMI_BAD_CATALOG_JSON) {
      out("kimi fake: invalid catalog output");
      return;
    }
    // A revoked Kimi login leaves the CLI its config but not a single model. FAKE_KIMI_CATALOG names a file with
    // models to add to the answer, so a test can offer new ones while the bridge runs, as the TUI does to the config.
    const added = process.env.FAKE_KIMI_CATALOG && existsSync(process.env.FAKE_KIMI_CATALOG)
      ? JSON.parse(readFileSync(process.env.FAKE_KIMI_CATALOG, "utf8"))
      : {};
    out(JSON.stringify({ providers: {}, models: process.env.FAKE_KIMI_NO_MODELS ? {} : { ...CATALOG, ...added } }, null, 2));
    return;
  }

  // --- kimi session list: the store of saved sessions ----------------------------------------------------------

  if (argv[0] === "session") {
    const store = readStore();
    const wantedCwd = option(["--cwd"]);
    const sessions = store.sessions
      .filter((entry) => option(["--all"]) !== null || !wantedCwd || samePath(entry.workDir, wantedCwd))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (argv.includes("--json")) out(JSON.stringify(sessions));
    else for (const entry of sessions) out(`${entry.updatedAt}  ${entry.id}  ${entry.title}`);
    return;
  }

  // --- prompt mode: kimi -p <instruction> --output-format stream-json ------------------------------------------

  const prompt = option(["--prompt", "-p"]);
  if (prompt === null) {
    err("kimi fake: nothing to do. Only --version, session list and prompt mode are implemented.");
    process.exitCode = 1;
    return;
  }
  const resumedId = option(["--resume", "-r", "--session", "-S"]);
  const format = option(["--output-format"]);
  // Every prompt run goes on record as "model effort": the alias it was asked for, and the effort the bridge
  // forces through the environment, "-" when it set none.
  if (process.env.FAKE_KIMI_HOME && existsSync(process.env.FAKE_KIMI_HOME)) {
    appendFileSync(path.join(process.env.FAKE_KIMI_HOME, "runs.log"), `${option(["-m", "--model"]) ?? "-"} ${process.env.KIMI_MODEL_THINKING_EFFORT ?? "-"}\n`);
  }
  if (format !== "stream-json") {
    err("kimi fake: only --output-format stream-json is implemented.");
    process.exitCode = 1;
    return;
  }

  // The bridge hands the task over as a short instruction naming a file; the task file holds the real prompt.
  const taskFile = /(?:file|файл)\s+("[^"]+"|\S+)/i.exec(prompt)?.[1]?.replaceAll('"', "");
  let task = "";
  try {
    task = taskFile ? readFileSync(taskFile, "utf8") : "";
  } catch {
    err(`kimi fake: the task file is unreadable: ${taskFile ?? "(none named)"}`);
    process.exitCode = 1;
    return;
  }

  if (/FAKE:auth\b/.test(task)) {
    err("Not logged in. Run `kimi login` to authenticate with Kimi Code.");
    process.exitCode = 1;
    return;
  }
  if (/FAKE:locked\b/.test(task)) {
    err("This session is locked by another kimi process.");
    process.exitCode = 4;
    return;
  }
  if (/FAKE:fail\b/.test(task)) {
    err("The request failed with HTTP 500 after 3 attempts.");
    process.exitCode = 1;
    return;
  }
  // The same shape a real run leaves: one changed file for the bridge to commit in its worktree.
  if (/FAKE:run\b/.test(task)) writeFileSync(path.join(process.cwd(), "NOTES.md"), "# Notes\n\nWritten by the fake Kimi.\n");

  const line = (message) => out(JSON.stringify(message));
  const sessionId = resumedId ?? `sess-fake-${process.pid}`;
  const taskLine = task.split(/\r?\n/).find((entry) => entry.trim() && !entry.startsWith("FAKE:")) ?? "";

  if (/FAKE:slow\b/.test(task)) {
    // Runs until it is stopped, finishing a command every few seconds, the way the Codex stand-in does.
    for (let index = 0; ; index += 1) {
      line({
        role: "assistant",
        tool_calls: [{ type: "function", id: `call_fake_${index}`, function: { name: "shell", arguments: JSON.stringify({ command: `echo slow ${index}` }) } }],
      });
      line({ role: "tool", tool_call_id: `call_fake_${index}`, content: String(index) });
      await sleep(2600);
    }
  }

  line({ role: "meta", type: "system.version", version: VERSION });
  // One command, the way Kimi runs its shell tool: the call is announced, then its result arrives.
  line({
    role: "assistant",
    tool_calls: [{ type: "function", id: "call_fake_1", function: { name: "shell", arguments: JSON.stringify({ command: "echo fake" }) } }],
  });
  line({ role: "tool", tool_call_id: "call_fake_1", content: "fake" });
  line({ role: "assistant", content: `Fake Kimi finished: ${taskLine.slice(0, 120)}` });
  line({ type: "goal.summary", goalId: null, status: null, reason: null, turnsUsed: null, tokensUsed: null, wallClockMs: null });
  line({
    role: "meta",
    type: "session.resume_hint",
    session_id: sessionId,
    command: `kimi -r ${sessionId}`,
    content: `To resume this session: kimi -r ${sessionId}`,
  });

  rememberSession(sessionId, taskLine);
}

function storeFile() {
  const home = process.env.FAKE_KIMI_HOME;
  return home ? path.join(home, "sessions.json") : null;
}

function readStore() {
  const file = storeFile();
  if (!file || !existsSync(file)) return { sessions: [] };
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { sessions: [] };
  }
}

function rememberSession(id, title) {
  const file = storeFile();
  if (!file) return;
  const store = readStore();
  const known = store.sessions.find((entry) => entry.id === id);
  if (known) {
    known.updatedAt = Date.now();
  } else {
    store.sessions.push({ id, title: title.slice(0, 60) || "Fake Kimi session", workDir: process.cwd(), updatedAt: Date.now(), archived: false });
  }
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
}

function samePath(left, right) {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}
