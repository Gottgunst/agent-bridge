// The Kimi Code CLI as a second provider: finds the executable, knows the model list and the saved defaults,
// and builds the command lines of prompt mode. Read-only for Kimi is by instruction only: unlike Codex, the
// CLI has no OS sandbox, and prompt mode runs with approvals decided for it.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { debug, killTree } from "./codex.mjs";

let cachedLaunch = null;
const exec = promisify(execFile);

async function isFile(candidate) {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

const pathDirectories = (environment) => (environment.PATH ?? "").split(path.delimiter).filter(Boolean);

// A .cmd launcher cannot be spawned without a shell on Windows; this is how resolveCodex wraps its last resort.
function launcherCommand(launcher, environment) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(launcher)) {
    return { command: launcher, args: [] };
  }
  // With /s, cmd.exe strips the first and last quotes if the command starts with a quote.
  // The @ prefix keeps the launcher's own quotes in place, including when later arguments contain quotes.
  return { command: environment.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "@", launcher] };
}

const probe = (launch, args) =>
  exec(launch.command, [...launch.args, ...args], { timeout: 30_000, windowsHide: true });

/** The command line that runs the `kimi` inside an installed @moonshot-ai/kimi-code package, or null. */
async function packageLaunch(packageDirectory, environment) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(packageDirectory, "package.json"), "utf8"));
  } catch {
    return null;
  }
  if (manifest?.name !== "@moonshot-ai/kimi-code" || typeof manifest.bin?.kimi !== "string") return null;
  const main = path.join(packageDirectory, manifest.bin.kimi);
  if (!(await isFile(main))) return null;
  debug(`checking kimi package ${packageDirectory}`);
  return { command: process.execPath, args: [main], source: `package ${packageDirectory}`, version: manifest.version ?? null };
}

/**
 * Locates Kimi Code CLI: the AGENT_BRIDGE_KIMI override, the binary on PATH, the npm package, or — on
 * Windows — a kimi.cmd launcher on PATH. The launch is cached; `refresh: true` re-resolves.
 */
export async function resolveKimi({ environment = process.env, refresh = false } = {}) {
  if (cachedLaunch && !refresh) return cachedLaunch;
  const remember = (launch) => {
    cachedLaunch = launch;
    return launch;
  };

  const override = environment.AGENT_BRIDGE_KIMI;
  if (override) {
    if (!(await isFile(override))) {
      throw new Error(`AGENT_BRIDGE_KIMI points to a missing file: ${override}`);
    }
    const wrapped = launcherCommand(override, environment);
    return remember({ ...wrapped, source: "AGENT_BRIDGE_KIMI", version: null });
  }

  const binary = process.platform === "win32" ? "kimi.exe" : "kimi";
  for (const directory of pathDirectories(environment)) {
    const candidate = path.join(directory, binary);
    if (await isFile(candidate)) return remember({ command: candidate, args: [], source: "PATH", version: null });
  }

  // The npm package ships the CLI as a module, so the server's own node runs it.
  const home = environment.HOME || environment.USERPROFILE;
  const roots = [
    path.join(path.dirname(process.execPath), "node_modules"),
    environment.APPDATA && path.join(environment.APPDATA, "npm", "node_modules"),
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules",
    home && path.join(home, ".bun", "install", "global", "node_modules"),
  ].filter(Boolean);
  for (const root of roots) {
    const launch = await packageLaunch(path.join(root, "@moonshot-ai", "kimi-code"), environment);
    if (launch) return remember(launch);
  }
  for (const directory of pathDirectories(environment)) {
    const launcher = path.join(directory, "kimi.cmd");
    if (await isFile(launcher)) {
      return remember({ ...launcherCommand(launcher, environment), source: `launcher ${launcher}`, version: null });
    }
  }

  throw new Error(
    "Kimi Code CLI was not found. Install it with `npm install -g @moonshot-ai/kimi-code`, log in with `kimi login`, " +
      "or set AGENT_BRIDGE_KIMI to the path of the kimi executable.",
  );
}

/** Runs `kimi --version`: a quick check that spends no model quota. The login state is not visible headless. */
export async function kimiStatus() {
  let launch;
  try {
    launch = await resolveKimi({ refresh: true });
  } catch (error) {
    return { found: false, message: error.message };
  }
  try {
    const { stdout } = await probe(launch, ["--version"]);
    // The CLI counts a session logged in while a refresh token is stored, and renews the access token itself.
    const loggedIn = (await kimiAccessToken()).canRefresh;
    return {
      found: true,
      source: launch.source,
      version: stdout.trim() || null,
      error: null,
      loggedIn,
      login: loggedIn ? "a Kimi Code login is stored; the CLI renews its access token" : "not logged in; run `kimi login` once to authenticate",
    };
  } catch (error) {
    return {
      found: true,
      source: launch.source,
      version: null,
      loggedIn: null,
      error: `kimi --version failed: ${typeof error.code === "number" ? `exit code ${error.code}` : error.message}`,
      login: null,
    };
  }
}

/**
 * The models the Kimi CLI offers: every alias `-m` takes, with the name the CLI shows in its picker. The CLI
 * fetches the list from the plan's server and keeps it in its config.toml, so `provider list` reads that file
 * and costs no quota; a model the plan no longer offers is gone from the answer. The call is made only when the
 * config exists, because without one the command would create it. Throws when there is no list to read, which
 * is also what a CLI too old for the `provider` command says.
 */
export async function kimiModelCatalog({ environment = process.env } = {}) {
  const home = kimiHome(environment);
  if (!(await isFile(path.join(home, "config.toml")))) {
    throw new Error("Kimi Code has no config yet; run `kimi login` first");
  }
  const { stdout } = await probe(await resolveKimi({ environment }), ["provider", "list", "--json"]);
  const table = listedModels(stdout);
  const { model: defaultModel } = await kimiDefaults(environment);
  return Object.entries(table)
    .filter(([, entry]) => entry && typeof entry === "object")
    .map(([alias, entry]) => {
      // The name is taken the way the CLI's own picker takes it: displayName, else the model id, else the alias.
      const displayName = [entry.displayName, entry.model].find((name) => typeof name === "string" && name) ?? alias;
      const facts = [];
      if (Number.isInteger(entry.maxContextSize) && entry.maxContextSize > 0) {
        facts.push(`${entry.maxContextSize.toLocaleString("en-US")} tokens of context`);
      }
      return {
        id: alias,
        displayName,
        description: facts.length ? `${facts.join("; ")}.` : "",
        hidden: false,
        isDefault: alias === defaultModel,
        efforts: Array.isArray(entry.supportEfforts) ? entry.supportEfforts.filter((effort) => typeof effort === "string") : [],
      };
    });
}

/** Read the models table without exposing CLI output, which can include provider keys. */
function listedModels(stdout) {
  let answer;
  try {
    answer = JSON.parse(stdout);
  } catch {
    throw new Error("kimi provider list --json printed no JSON");
  }
  const table = answer?.models;
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    throw new Error("kimi provider list --json named no models table");
  }
  return table;
}

/**
 * What changes when the CLI's list of models does: the model tables of its config, as text. `provider list`
 * reads them, so a reading of the list holds as long as this is what it was. The rest of the config — the
 * default model, the effort — changes more often and leaves the list as it is. Null when the config is unreadable.
 */
export async function kimiModelTables(environment = process.env) {
  try {
    const contents = await readFile(path.join(kimiHome(environment), "config.toml"), "utf8");
    return contents.split(/(?=^\s*\[)/m).filter((section) => /^\s*\[models\./.test(section)).join("");
  } catch {
    return null;
  }
}

/** The model and thinking effort set in the Kimi config, when they are set there at all. */
export async function kimiDefaults(environment = process.env) {
  const file = path.join(kimiHome(environment), "config.toml");
  try {
    const contents = await readFile(file, "utf8");
    const topLevel = contents.split(/^\s*\[/m)[0];
    const model = /^\s*default_model\s*=\s*"([^"\r\n]+)"/m.exec(topLevel)?.[1] ?? null;
    const thinking = /^\s*\[thinking\][^[]*/m.exec(contents)?.[0] ?? "";
    const effort = /^\s*effort\s*=\s*"([^"\r\n]+)"/m.exec(thinking)?.[1] ?? null;
    return { file, model, effort };
  } catch {
    return { file, model: null, effort: null };
  }
}

// --- Usage: the same /usages endpoint the CLI's own /usage command draws on ------------------------

// The sections of the user's config.toml the credential slot and the API base live in, as the section
// header names them (without the brackets).
const PROVIDER_SECTION = 'providers."managed:kimi-code"';
const OAUTH_SECTION = 'providers."managed:kimi-code".oauth';

function kimiHome(environment) {
  return environment.KIMI_CODE_HOME || path.join(homedir(), ".kimi-code");
}

/**
 * The OAuth credential slot and API base the login wrote: the oauth key of the managed provider names a
 * file under credentials/, and the provider's base_url names the region. Falls back to the plain slot and
 * the default region when the config does not say.
 */
export async function kimiCredential({ environment = process.env } = {}) {
  const home = kimiHome(environment);
  let slot = "kimi-code";
  let base = environment.KIMI_CODE_BASE_URL ?? "https://api.kimi.com/coding/v1";
  try {
    const contents = await readFile(path.join(home, "config.toml"), "utf8");
    let section = "";
    for (const line of contents.split(/\r?\n/)) {
      const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (header) {
        section = header[1];
        continue;
      }
      const pair = /^\s*([a-z_]+)\s*=\s*"([^"\r\n]+)"/.exec(line);
      if (!pair) continue;
      const [, key, value] = pair;
      if (section === PROVIDER_SECTION && key === "base_url") base = value;
      if (section === OAUTH_SECTION && key === "key") {
        slot = value.startsWith("oauth/") ? value.slice(6) : value;
      }
    }
  } catch {
    // No config: the fallback slot and region stand.
  }
  if (!/^[a-z0-9-]+$/.test(slot)) slot = "kimi-code";
  return { home, slot, base: base.replace(/\/+$/, "") };
}

/**
 * The stored OAuth credential of the slot: the access token with its expiry in epoch milliseconds, and whether
 * a refresh token is stored to renew it. The CLI empties both tokens when it revokes a login, which is what
 * tells a renewable login from no login at all.
 */
export async function kimiAccessToken({ environment = process.env } = {}) {
  const { home, slot } = await kimiCredential({ environment });
  try {
    const parsed = JSON.parse(await readFile(path.join(home, "credentials", `${slot}.json`), "utf8"));
    const token = typeof parsed.access_token === "string" && parsed.access_token ? parsed.access_token : null;
    const expiresAt = typeof parsed.expires_at === "number" ? parsed.expires_at * 1000 : null;
    return {
      token: token && expiresAt ? token : null,
      expiresAt,
      canRefresh: typeof parsed.refresh_token === "string" && parsed.refresh_token.length > 0,
    };
  } catch {
    return { token: null, expiresAt: null, canRefresh: false };
  }
}

// The access token lives fifteen minutes, and only the CLI renews it. With a refresh token stored, `kimi login`
// is that renewal and nothing more: it refreshes silently, opens no browser and spends no model quota. Without
// one it turns into the device-code flow and opens the login page in the browser — so the bridge calls it only
// when a refresh token is stored, and ends the process as soon as that flow shows. The calls of one process are
// shared: the panel and a tool may ask at once.
const LOGIN_TIMEOUT_MS = 30_000;
const DEVICE_LOGIN = "device login";
let reloginInFlight = null;

function renewLogin(launch) {
  return new Promise((resolve) => {
    let done = false;
    let deviceFlow = false;
    let seen = "";
    const finish = (outcome) => {
      if (done) return;
      done = true;
      resolve(outcome);
    };
    const child = execFile(
      launch.command,
      [...launch.args, "login"],
      { timeout: LOGIN_TIMEOUT_MS, windowsHide: true },
      (error, _stdout, stderr) => {
        // What the CLI said comes first; a process that never ran leaves only the spawn error.
        const detail = String(stderr ?? "").trim() || (error ? error.message : "");
        if (!error) return finish({ ok: true, detail });
        finish({ ok: false, reason: deviceFlow ? "browser" : error.killed || error.signal ? "timeout" : "failed", detail });
      },
    );
    // The marker means the CLI is waiting for the user in the browser; nothing more will come from this process.
    child.stderr?.on("data", (chunk) => {
      seen = (seen + String(chunk)).slice(-4096);
      if (!deviceFlow && seen.includes(DEVICE_LOGIN)) {
        deviceFlow = true;
        killTree(child);
      }
    });
  });
}

/** Renews the stored Kimi login through the CLI; the note above says when the bridge may call it. */
export async function kimiRelogin() {
  reloginInFlight ??= (async () => {
    const launch = await resolveKimi();
    debug("kimi login: renewing the access token");
    return renewLogin(launch);
  })().finally(() => {
    reloginInFlight = null;
  });
  return reloginInFlight;
}

// A token with less than this left is renewed before use: the request itself takes about a second.
const RENEW_MARGIN_MS = 60_000;

const unavailable = (reason, error, extra = {}) => ({ available: false, reason, error, windows: [], extraUsage: null, ...extra });

const firstLine = (text) => text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";

// What a failed renewal means for the user. The device-code page the CLI may have opened is not repeated.
function loginFailure(login) {
  if (login.reason === "browser") {
    return "the stored Kimi login was revoked: the CLI opened the login page in the browser — finish it there, or run `kimi login`";
  }
  if (login.reason === "timeout") return `kimi login did not finish in ${LOGIN_TIMEOUT_MS / 1000} seconds`;
  return `renewing the Kimi login did not succeed: ${firstLine(login.detail) || "the CLI said nothing"}`;
}

/**
 * The subscription usage of the Kimi Code plan: the same `/usages` endpoint the CLI's own /usage command
 * draws on, called with the access token the login stored. The token lives fifteen minutes, so an expired
 * one is renewed by `kimi login` before the call, and a token refused before its expiry is renewed once.
 */
export async function kimiUsage({ environment = process.env, fetchImpl = fetch } = {}) {
  const { base } = await kimiCredential({ environment });
  let credential = await kimiAccessToken({ environment });

  // One call of the endpoint. It answers with the outcome, or with null when the token was refused (HTTP 401)
  // and a renewed one may still be worth a try.
  const ask = async (token) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const failure = (error) =>
      error.name === "AbortError"
        ? unavailable("timeout", "the usage request timed out")
        : unavailable("unreachable", `the usage request failed: ${error.message}`);
    // The timeout covers the body too: the answer is read whole while it still runs.
    let response;
    let body = "";
    try {
      response = await fetchImpl(`${base}/usages`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: controller.signal,
      });
      if (response.ok) body = await response.text();
    } catch (error) {
      return failure(error);
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401) return null;
    if (!response.ok) return unavailable("http", `the usage request answered HTTP ${response.status}`, { status: response.status });
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      return unavailable("not-json", "the usage answer is not JSON");
    }
    const usages = payload && typeof payload === "object" ? payload.usages ?? {} : {};
    const entry = (raw) => {
      const ratio = raw && typeof raw === "object" ? raw.used_ratio : undefined;
      if (typeof ratio !== "number" || !Number.isFinite(ratio)) return null;
      const resetAt = typeof raw.reset_time === "string" && raw.reset_time ? Date.parse(raw.reset_time) || null : null;
      return { usedPercent: Math.round(ratio * 1000) / 10, resetsAt: resetAt };
    };
    const windows = [
      ["fiveHour", "limit_5h"],
      ["weekly", "limit_7d"],
      ["monthTotal", "limit_month_total"],
      ["monthCode", "limit_month_code"],
    ]
      .map(([id, key]) => ({ id, ...(entry(usages[key]) ?? { usedPercent: null, resetsAt: null }) }))
      .filter((window) => window.usedPercent !== null);
    const wallet = payload?.boosterWallet?.balance;
    const extraUsage =
      wallet?.type === "BOOSTER" && typeof wallet.amountLeft === "number"
        ? { amountLeft: wallet.amountLeft, currency: payload.boosterWallet.monthlyChargeLimit?.currency ?? "" }
        : null;
    if (!windows.length && !extraUsage) {
      return unavailable("no-plan", "the usage answer named no windows (is this a Kimi Code plan?)");
    }
    return { available: true, reason: null, error: null, windows, extraUsage };
  };

  // Two rounds at most: renew the login once, then ask again with what the CLI stored.
  for (let round = 0; round < 2; round++) {
    const stale = !credential.token || credential.expiresAt <= Date.now() + RENEW_MARGIN_MS;
    if (!stale) {
      const answer = await ask(credential.token);
      if (answer) return answer;
      if (round > 0 || !credential.canRefresh) return unavailable("rejected", "Kimi refused the stored login; run `kimi login`");
    } else if (round > 0) {
      return unavailable("login-failed", "kimi login stored no fresh token; run `kimi login`");
    } else if (!credential.canRefresh) {
      return unavailable(
        "no-login",
        credential.token
          ? "the stored Kimi token has expired and cannot be renewed; run `kimi login`"
          : "no stored Kimi login found (run `kimi login`)",
      );
    }
    const login = await kimiRelogin().catch((error) => ({ ok: false, reason: "failed", detail: error.message }));
    if (!login.ok) return unavailable(login.reason, loginFailure(login));
    credential = await kimiAccessToken({ environment });
  }
  return unavailable("login-failed", "kimi login stored no fresh token; run `kimi login`");
}

// The prompt itself goes into a scratch file: Kimi takes it as one argv value, and Windows command lines
// end at 32 KiB. The instruction only names the file; `--add-dir` grants the CLI access to it.
const taskInstruction = (taskFile) =>
  `Read the file "${taskFile}" and carry out the task it describes. The file holds your complete instructions; this sentence is only the envelope.`;

/**
 * The command line of one Kimi prompt run. The working directory is the process cwd, a follow-up resumes
 * its session with `-r`, and the final message arrives on the stream, so there is no output file. The task
 * file sits in the job's scratch directory, which `--add-dir` adds to the workspace for this session.
 */
export function kimiArguments({ threadId, model }) {
  return (taskFile) => [
    "--output-format",
    "stream-json",
    ...(model ? ["-m", model] : []),
    "--add-dir",
    path.dirname(taskFile),
    ...(threadId ? ["-r", threadId] : []),
    "-p",
    taskInstruction(taskFile),
  ];
}

// Kimi has no effort flag: the effort of one run is forced through the CLI's environment, for the kimi provider
// alone. With the variable absent, the CLI takes the effort from the [thinking] section of its config.
const KIMI_EFFORT_VARIABLE = "KIMI_MODEL_THINKING_EFFORT";

/**
 * The environment of one Kimi prompt run: the bridge's own, with the effort forced onto the CLI when one was
 * chosen and the variable removed when none was. A value inherited from the bridge's surroundings — a shell
 * profile, say — never speaks for the bridge.
 */
export function kimiEnvironment(effort, environment = process.env) {
  const env = { ...environment };
  // Windows tells variables apart without regard to the case of their names.
  const sameName = (name) => (process.platform === "win32" ? name.toUpperCase() === KIMI_EFFORT_VARIABLE : name === KIMI_EFFORT_VARIABLE);
  for (const name of Object.keys(env)) if (sameName(name)) delete env[name];
  if (effort) env[KIMI_EFFORT_VARIABLE] = effort;
  return env;
}

/** The directory a saved Kimi session works in, or null when the session is unknown. */
export async function kimiSessionDirectory(launch, sessionId) {
  try {
    const { stdout } = await probe(launch, ["session", "list", "--json", "--all", "--limit", "200"]);
    const sessions = JSON.parse(stdout);
    if (!Array.isArray(sessions)) return null;
    return sessions.find((entry) => entry?.id === sessionId)?.workDir ?? null;
  } catch {
    return null;
  }
}
