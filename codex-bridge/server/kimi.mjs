// The Kimi Code CLI as a second provider: finds the executable, knows the model list and the saved defaults,
// and builds the command lines of prompt mode. Read-only for Kimi is by instruction only: unlike Codex, the
// CLI has no OS sandbox, and prompt mode runs with approvals decided for it.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { debug } from "./codex.mjs";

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
 * Locates Kimi Code CLI: the CODEX_BRIDGE_KIMI override, the binary on PATH, the npm package, or — on
 * Windows — a kimi.cmd launcher on PATH. The launch is cached; `refresh: true` re-resolves.
 */
export async function resolveKimi({ environment = process.env, refresh = false } = {}) {
  if (cachedLaunch && !refresh) return cachedLaunch;
  const remember = (launch) => {
    cachedLaunch = launch;
    return launch;
  };

  const override = environment.CODEX_BRIDGE_KIMI;
  if (override) {
    if (!(await isFile(override))) {
      throw new Error(`CODEX_BRIDGE_KIMI points to a missing file: ${override}`);
    }
    const wrapped = launcherCommand(override, environment);
    return remember({ ...wrapped, source: "CODEX_BRIDGE_KIMI", version: null });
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
      "or set CODEX_BRIDGE_KIMI to the path of the kimi executable.",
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
    return {
      found: true,
      source: launch.source,
      version: stdout.trim() || null,
      error: null,
      // There is no headless login check, so a failed job is where auth problems surface.
      loggedIn: null,
      login: "not visible headless; a failed job reports login problems. Run `kimi login` once to authenticate.",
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

// The models of the Kimi Code subscription, as the documentation lists them. Platform-only ids such as
// kimi-k2-thinking do not exist here; a mistyped alias silently falls back, so the bridge validates names.
export const KIMI_CATALOG = [
  {
    id: "kimi-code/kimi-for-coding",
    displayName: "Kimi for Coding",
    description: "K2.8 Preview, the coding plan's flagship. Thinking on by default at max effort.",
    hidden: false,
    isDefault: false,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-code/kimi-for-coding-highspeed",
    displayName: "Kimi for Coding Highspeed",
    description: "The same K2.8 Preview, served faster for short tasks.",
    hidden: false,
    isDefault: false,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-code/k3.1-pro",
    displayName: "K3.1 Pro",
    description: "K3.1 Pro, one million tokens of context. Thinking cannot be turned off.",
    hidden: false,
    isDefault: false,
    efforts: ["low", "high", "max"],
  },
  {
    id: "kimi-code/k3.1-pro-highspeed",
    displayName: "K3.1 Pro Highspeed",
    description: "The same K3.1 Pro, served faster for short tasks.",
    hidden: false,
    isDefault: false,
    efforts: ["low", "high", "max"],
  },
];

/** The model and thinking effort set in the Kimi config, when they are set there at all. */
export async function kimiDefaults(environment = process.env) {
  const home = environment.HOME || environment.USERPROFILE;
  const file = path.join(environment.KIMI_CODE_HOME || (home && path.join(home, ".kimi-code")), "config.toml");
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
