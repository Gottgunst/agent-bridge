// Finds the Codex CLI and runs it non-interactively. The bridge starts Codex in a read-only sandbox only.
import { spawn, spawnSync } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const BINARY = process.platform === "win32" ? "codex.exe" : "codex";
const TARGET_TRIPLE = {
  "win32:x64": "x86_64-pc-windows-msvc",
  "win32:arm64": "aarch64-pc-windows-msvc",
  "darwin:x64": "x86_64-apple-darwin",
  "darwin:arm64": "aarch64-apple-darwin",
  "linux:x64": "x86_64-unknown-linux-musl",
  "linux:arm64": "aarch64-unknown-linux-musl",
}[`${process.platform}:${process.arch}`];
// Codex ships its executable inside a platform package named after the running platform.
const PLATFORM_PACKAGE = TARGET_TRIPLE
  ? `@openai/codex-${process.platform}-${process.arch}`
  : null;
const STDERR_TAIL = 2000;

// Set AGENT_BRIDGE_DEBUG=1 to trace how Codex is located; the trace goes to stderr, never to stdout.
export const debug = (message) => {
  if (process.env.AGENT_BRIDGE_DEBUG) process.stderr.write(`[agent-bridge] ${message}\n`);
};

let cachedLaunch = null;

async function isFile(candidate) {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function listDirectories(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => path.join(directory, entry.name));
  } catch {
    return [];
  }
}

const pathDirectories = (environment) =>
  (environment.PATH ?? "").split(path.delimiter).filter(Boolean);

function compareVersions(left, right) {
  const parse = (value) =>
    String(value)
      .split(".")
      .map((part) => parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

// Returns the native executable inside an installed @openai/codex package, or null.
async function packageBinary(packageDirectory) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(packageDirectory, "package.json"), "utf8"));
  } catch {
    return null;
  }
  debug(`checking package ${packageDirectory}`);
  if (manifest?.name !== "@openai/codex" || typeof manifest.version !== "string") return null;
  if (!PLATFORM_PACKAGE) {
    debug(`unsupported platform ${process.platform}:${process.arch}`);
    return null;
  }

  let real = packageDirectory;
  try {
    real = await realpath(packageDirectory);
  } catch {
    // Keep the unresolved path.
  }
  // npm nests or hoists the platform package; pnpm places it next to the real package directory.
  const platformPackages = [
    path.join(packageDirectory, "node_modules", PLATFORM_PACKAGE),
    path.join(real, "node_modules", PLATFORM_PACKAGE),
    path.join(packageDirectory, "..", PLATFORM_PACKAGE),
    path.join(real, "..", PLATFORM_PACKAGE),
  ];
  // The executable sits under "vendor" inside the platform package, or of the package itself in older layouts.
  const vendors = [
    ...platformPackages.map((directory) => path.join(directory, "vendor")),
    path.join(packageDirectory, "vendor"),
  ];
  for (const vendor of vendors) {
    const binary = path.join(vendor, TARGET_TRIPLE, "bin", BINARY);
    if (await isFile(binary)) {
      return { version: manifest.version, binary, packageDirectory: real };
    }
    debug(`no executable at ${binary}`);
  }
  return null;
}

// Every global node_modules tree where @openai/codex may be installed, best guess first.
async function packageCandidates(environment) {
  const roots = new Set();
  const home = environment.HOME || environment.USERPROFILE;
  const appData = environment.APPDATA;
  const localAppData = environment.LOCALAPPDATA;
  const add = (value) => {
    if (value) roots.add(value);
  };

  add(path.join(path.dirname(process.execPath), "node_modules"));
  add(appData && path.join(appData, "npm", "node_modules"));
  add("/usr/local/lib/node_modules");
  add("/usr/lib/node_modules");
  add(home && path.join(home, ".bun", "install", "global", "node_modules"));

  // fnm keeps one installation per Node version plus a stable "default" alias.
  const fnmDirectory =
    environment.FNM_DIR ||
    (process.platform === "win32"
      ? appData && path.join(appData, "fnm")
      : home && path.join(home, ".local", "share", "fnm"));
  if (fnmDirectory) {
    add(path.join(fnmDirectory, "aliases", "default", "node_modules"));
    for (const version of await listDirectories(path.join(fnmDirectory, "node-versions"))) {
      add(path.join(version, "installation", "node_modules"));
      add(path.join(version, "installation", "lib", "node_modules"));
    }
  }

  // pnpm keeps one global tree per major version.
  if (localAppData) {
    for (const store of await listDirectories(path.join(localAppData, "pnpm", "global"))) {
      add(path.join(store, "node_modules"));
    }
  }

  // A launcher on PATH lives in a global tree whose packages sit in ./node_modules beside it.
  for (const directory of pathDirectories(environment)) {
    if (await isFile(path.join(directory, "codex.cmd"))) add(path.join(directory, "node_modules"));
  }

  const found = [];
  for (const root of roots) {
    const candidate = await packageBinary(path.join(root, "@openai", "codex"));
    if (candidate) found.push(candidate);
  }
  return found.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Locates Codex: the AGENT_BRIDGE_CODEX override, the native binary or a package installation.
 * On Windows a bare `codex` on PATH is a .cmd launcher that cannot be spawned without a shell,
 * so it is the last resort, wrapped in cmd.
 */
export async function resolveCodex({ environment = process.env, refresh = false } = {}) {
  if (cachedLaunch && !refresh) return cachedLaunch;
  const remember = (launch) => {
    cachedLaunch = launch;
    return launch;
  };

  const override = environment.AGENT_BRIDGE_CODEX;
  if (override) {
    if (!(await isFile(override))) {
      throw new Error(`AGENT_BRIDGE_CODEX points to a missing file: ${override}`);
    }
    return remember({ command: override, args: [], source: "AGENT_BRIDGE_CODEX", version: null });
  }

  for (const directory of pathDirectories(environment)) {
    const binary = path.join(directory, BINARY);
    if (await isFile(binary)) return remember({ command: binary, args: [], source: "PATH", version: null });
  }

  const installed = await packageCandidates(environment);
  const [packaged] = installed;
  if (packaged) {
    return remember({
      command: packaged.binary,
      args: [],
      source: `package ${packaged.packageDirectory}`,
      version: packaged.version,
    });
  }

  if (process.platform === "win32") {
    for (const directory of pathDirectories(environment)) {
      const launcher = path.join(directory, "codex.cmd");
      if (await isFile(launcher)) {
        return remember({
          command: environment.ComSpec || "cmd.exe",
          args: ["/d", "/c", launcher],
          source: `launcher ${launcher}`,
          version: null,
        });
      }
    }
  }

  throw new Error(
    "Codex CLI was not found. Install it with `npm install -g @openai/codex`, log in with `codex login`, " +
      "or set AGENT_BRIDGE_CODEX to the path of the codex executable.",
  );
}

/** Runs `codex --version` and `codex login status`: quick checks that spend no model quota. */
export async function codexStatus() {
  let launch;
  try {
    launch = await resolveCodex({ refresh: true });
  } catch (error) {
    return { found: false, message: error.message };
  }
  const run = (argv) =>
    spawnSync(launch.command, [...launch.args, ...argv], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
  const version = run(["--version"]);
  const login = run(["login", "status"]);
  return {
    found: true,
    source: launch.source,
    version: (version.stdout ?? "").trim() || null,
    loggedIn: login.status === 0,
    login: (login.stdout ?? "").trim() || (login.stderr ?? "").trim(),
  };
}

export function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (killed.status === 0) return;
  }
  child.kill("SIGKILL");
}

// Codex logs unrelated MCP server problems and approval notices on stderr; keep only what explains a failed run.
const STDERR_NOISE =
  /rmcp::transport|codex_mcp_startup|codex_memories_write|Reading additional input from stdin|This thread is configured to ask a human for approval|^- To (review requests yourself|change the thread's saved reviewer|disable approval prompts)/;

function stderrSummary(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !STDERR_NOISE.test(line))
    .join("\n")
    .slice(-STDERR_TAIL);
}

/**
 * Runs Codex once. `input` is written to stdin, so prompts never cross a shell.
 * `onEvent` receives the Codex event objects (those with a string `type`); `onLine` receives every JSON line
 * of the stream, which is how the Kimi provider reads its own `role`-shaped lines. `env`, when given, is the
 * child's whole environment instead of the bridge's own: that is how the Kimi provider hands over the effort.
 * The returned promise resolves with the outcome; `promise.cancel()` stops the process tree.
 */
export function runCodex(launch, { cwd, argv, input, timeoutMs, onEvent, onLine, onProcess, env }) {
  let child = null;
  let timer = null;
  let cancelRequested = false;
  let timedOut = false;

  const promise = new Promise((resolve) => {
    let settled = false;
    let pending = "";
    let stderr = "";
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child = spawn(launch.command, [...launch.args, ...argv], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // A child without an environment of its own inherits the bridge's.
      ...(env ? { env } : {}),
    });
    onProcess?.(child);
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) emit(line);
        newline = pending.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL * 4);
    });
    child.stdin.on("error", () => {
      // Codex may exit before it reads the prompt.
    });
    child.on("error", (error) => {
      settle({ exitCode: null, timedOut, cancelRequested, spawnError: error.message, stderr: stderrSummary(stderr) });
    });
    child.on("close", (exitCode) => {
      // A last line may arrive without its newline, typically the final event of a killed or terse Codex.
      const tail = pending.trim();
      if (tail) emit(tail);
      settle({ exitCode, timedOut, cancelRequested, spawnError: null, stderr: stderrSummary(stderr) });
    });
    child.stdin.end(input);

    function emit(line) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      onLine?.(event);
      if (typeof event.type === "string") onEvent?.(event);
    }
  });

  promise.cancel = () => {
    if (!child || child.exitCode !== null || child.signalCode) return;
    cancelRequested = true;
    killTree(child);
  };
  return promise;
}

/** The final agent message that `codex exec --output-last-message` wrote, or null. */
export async function readLastMessage(file) {
  try {
    const text = (await readFile(file, "utf8")).trim();
    return text || null;
  } catch {
    return null;
  }
}
