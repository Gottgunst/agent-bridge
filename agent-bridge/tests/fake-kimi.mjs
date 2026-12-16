// A stand-in for the Kimi Code CLI that answers the bridge with plausible data and spends no Kimi quota.
// The tests point AGENT_BRIDGE_KIMI at a launcher that runs node with this file, so a process started with
// Kimi's arguments (--version, session list, prompt mode) behaves like Kimi Code CLI in stream-json mode.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const VERSION = "2.10.1-fake";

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
