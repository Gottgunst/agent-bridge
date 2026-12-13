// Tool definitions and the job registry of the Codex bridge.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexStatus, readLastMessage, resolveCodex, runCodex } from "./codex.mjs";
import { accountUsage, codexDefaults, modelCatalog, threadDirectory } from "./catalog.mjs";
import {
  describeScope,
  filesReviewPrompt,
  planPrompt,
  reviewInstructions,
  runPrompt,
} from "./prompts.mjs";

const manifest = JSON.parse(
  readFileSync(new URL("../.zcode-plugin/plugin.json", import.meta.url), "utf8"),
);
export const SERVER_INFO = { name: manifest.name, version: manifest.version };

const KINDS = ["plan", "review", "run"];
const KIND_LABELS = { plan: "planning", review: "review", run: "execution" };
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const SCOPES = ["uncommitted", "branch", "commit", "files"];
// The server entry in .mcp.json allows 600000 ms per call, and progress notifications reset that timer.
const DEFAULT_WAIT_MS = 600_000;
const MAX_WAIT_MS = 1_200_000;
// Without a progress token the host cannot be kept waiting, so the call returns a pending job early.
const UNNOTIFIED_WAIT_MS = 20_000;
const JOB_TIMEOUT_MS = envInteger("CODEX_BRIDGE_TIMEOUT_MS", 1_200_000);
const MAX_CONCURRENT = envInteger("CODEX_BRIDGE_MAX_CONCURRENT", 2);
const KEEP_FINISHED = 20;
const PROGRESS_EVERY_MS = 10_000;
const CATALOG_TTL_MS = 600_000;
// A plan-usage reading may stand for "before the job" only while it is this fresh.
const USAGE_REUSE_MS = 120_000;
const ACTIVITY_LENGTH = 100;

function envInteger(name, fallback) {
  const value = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

class ToolError extends Error {}

function text(args, name, { required = false } = {}) {
  const value = args[name];
  if (value === undefined || value === null) {
    if (required) throw new ToolError(`Missing required argument "${name}".`);
    return undefined;
  }
  if (typeof value !== "string") throw new ToolError(`Argument "${name}" must be a string.`);
  const trimmed = value.trim();
  if (!trimmed && required) throw new ToolError(`Argument "${name}" must not be empty.`);
  return trimmed || undefined;
}

function choice(args, name, allowed, { required = false } = {}) {
  const value = text(args, name, { required });
  if (value !== undefined && !allowed.includes(value)) {
    throw new ToolError(`Argument "${name}" must be one of: ${allowed.join(", ")}.`);
  }
  return value;
}

function list(args, name) {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ToolError(`Argument "${name}" must be a list of strings.`);
  }
  const items = value.map((item) => item.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function milliseconds(args, name, fallback, maximum) {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new ToolError(`Argument "${name}" must be a non-negative integer (milliseconds).`);
  }
  return Math.min(value, maximum);
}

function boolean(args, name) {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new ToolError(`Argument "${name}" must be true or false.`);
  return value;
}

async function directory(args) {
  const value = text(args, "cwd", { required: true });
  if (!path.isAbsolute(value)) {
    throw new ToolError(`Argument "cwd" must be an absolute path, got "${value}".`);
  }
  try {
    if (!(await stat(value)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new ToolError(`The directory in "cwd" was not found: ${value}`);
  }
  return value;
}

const shortened = (value) => {
  const flat = String(value).replace(/\s+/g, " ").trim();
  return flat.length > ACTIVITY_LENGTH ? `${flat.slice(0, ACTIVITY_LENGTH - 1)}…` : flat;
};

// --- Plugin settings and the model catalog -------------------------------------------------------

// Defaults per task kind come from the plugin settings in ZCode (Settings → Plugins → Codex Bridge).
// .mcp.json hands them over as CODEX_BRIDGE_<KIND>_MODEL and CODEX_BRIDGE_<KIND>_EFFORT; empty means "leave it to Codex".
// The titles are the ones the user sees in the plugin settings.
const SETTING_TITLES = {
  planModel: "Модель для планирования",
  planEffort: "Усилие для планирования",
  reviewModel: "Модель для ревью",
  reviewEffort: "Усилие для ревью",
  runModel: "Модель для исполнения",
  runEffort: "Усилие для исполнения",
};

function envDefaults(kind) {
  const prefix = `CODEX_BRIDGE_${kind.toUpperCase()}_`;
  const setting = (suffix) => (process.env[prefix + suffix] ?? "").trim() || null;
  return { model: setting("MODEL"), effort: setting("EFFORT") };
}

// The model and effort a kind runs with when the call names none: a choice saved from the panel wins, else the
// plugin setting, else nothing — Codex then picks by itself. A saved null pins that: even the plugin setting yields.
function defaultsFor(kind) {
  const env = envDefaults(kind);
  const stored = storedChoices()[kind];
  return {
    model: stored && "model" in stored ? stored.model : env.model,
    effort: stored && "effort" in stored ? stored.effort : env.effort,
  };
}

// The choices saved from the session panel live in a file of their own, so that codex_defaults can change them
// without the ZCode settings screen. A saved field beats the plugin setting; null pins "let Codex pick".
const BRIDGE_HOME = (process.env.CODEX_BRIDGE_HOME ?? "").trim() || path.join(os.homedir(), ".codex-bridge");
const SETTINGS_FILE = path.join(BRIDGE_HOME, "settings.json");

function storedChoices() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean = {};
    for (const kind of KINDS) {
      const entry = parsed[kind];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const saved = {};
      if ("model" in entry && (entry.model === null || typeof entry.model === "string")) saved.model = entry.model;
      if ("effort" in entry && (entry.effort === null || typeof entry.effort === "string")) saved.effort = entry.effort;
      if (Object.keys(saved).length) clean[kind] = saved;
    }
    return clean;
  } catch {
    // Nothing saved yet, or a file a hand wrote: the plugin settings rule as if it were not there.
    return {};
  }
}

function saveStoredChoices(choices) {
  mkdirSync(BRIDGE_HOME, { recursive: true });
  writeFileSync(SETTINGS_FILE, `${JSON.stringify(choices, null, 2)}\n`);
}

let catalog = { at: 0, models: null, error: null };

async function currentCatalog() {
  if (Date.now() - catalog.at < CATALOG_TTL_MS) return catalog;
  const fetched = { at: Date.now(), models: null, error: null };
  try {
    fetched.models = await modelCatalog(await resolveCodex());
  } catch (error) {
    // A failure is remembered as long as a success, so a broken app-server cannot slow down every call.
    fetched.error = error.message;
  }
  catalog = fetched;
  return catalog;
}

/**
 * The model and effort a job runs with: the call's arguments, else the plugin settings, else whatever Codex
 * picks by itself. Codex accepts an effort the model does not support without a word, so the bridge refuses it.
 */
async function settleChoice(kind, args) {
  const defaults = defaultsFor(kind);
  const askedModel = text(args, "model");
  const askedEffort = choice(args, "effort", EFFORTS);
  const model = askedModel ?? defaults.model;
  const effort = askedEffort ?? defaults.effort;
  // Names the place the user has to fix when a value turns out to be unusable.
  const blamed = (field, asked) => {
    if (asked !== undefined) return `Argument "${field}"`;
    const stored = storedChoices()[kind];
    if (stored && field.toLowerCase() in stored) {
      return `The choice in the Codex Bridge panel for ${KIND_LABELS[kind]}`;
    }
    return `The plugin setting "${SETTING_TITLES[kind + field]}"`;
  };
  if (!model && !effort) return { model, effort };

  if (effort && !EFFORTS.includes(effort)) {
    throw new ToolError(
      `${blamed("Effort", askedEffort)} has the effort "${effort}", which is not known. Choose one of: ${EFFORTS.join(", ")}.`,
    );
  }
  const { models } = await currentCatalog();
  if (models) {
    const selectable = models.filter((entry) => !entry.hidden);
    if (model && !selectable.some((entry) => entry.id === model)) {
      const ids = selectable.map((entry) => entry.id).join(", ");
      throw new ToolError(
        `${blamed("Model", askedModel)} has the model "${model}", which is not available to this account. Choose one of: ${ids}.`,
      );
    }
    const chosen = model ?? (await codexDefaults()).model ?? models.find((entry) => entry.isDefault)?.id;
    const entry = selectable.find((item) => item.id === chosen);
    if (effort && entry && !entry.efforts.includes(effort)) {
      throw new ToolError(
        `${blamed("Effort", askedEffort)} has the effort "${effort}", which model ${chosen} does not support. Its efforts: ${entry.efforts.join(", ")}.`,
      );
    }
  }
  return { model, effort };
}

// What each kind of task runs with when a call names no model or effort: null means Codex decides by itself.
async function defaultChoices(models) {
  const configured = await codexDefaults();
  const choices = [];
  for (const kind of KINDS) {
    const env = envDefaults(kind);
    const stored = storedChoices()[kind];
    const saved = (field) => stored && field in stored;
    // A value comes from the panel, else from the plugin settings, else from the Codex config, else from Codex itself.
    const source = (field, setting, config) =>
      saved(field) ? "bridge panel" : setting ? "plugin settings" : config ? "Codex config" : null;
    const model = saved("model")
      ? stored.model
      : env.model ?? configured.model ?? models?.find((entry) => entry.isDefault)?.id ?? null;
    const effort = saved("effort") ? stored.effort : env.effort ?? configured.effort ?? null;
    const entry = models?.find((item) => item.id === model && !item.hidden) ?? null;
    const warnings = [];
    if (model && models && !entry) warnings.push("this model is not available to this account");
    if (effort && entry && !entry.efforts.includes(effort)) {
      warnings.push(`model ${model} does not support this effort`);
    }
    choices.push({
      kind,
      model,
      effort,
      modelSource: source("model", env.model, configured.model),
      effortSource: source("effort", env.effort, configured.effort),
      warnings,
    });
  }
  return choices;
}

// The same choices as the lines codex_status prints, with unusable settings pointed out.
function describeDefaults(choices) {
  return choices.map((choice) => {
    const label = { plan: "Planning", review: "Review", run: "Execution" }[choice.kind];
    return (
      `${label}: model ${choice.model ?? "the Codex default"}` +
      `${choice.modelSource ? ` (${choice.modelSource})` : ""}, ` +
      `effort ${choice.effort ?? "the model default"}` +
      `${choice.effort && choice.effortSource ? ` (${choice.effortSource})` : ""}` +
      `${choice.warnings.length ? `. Warning: ${choice.warnings.join("; ")}.` : ""}`
    );
  });
}

// --- Plan usage, as percentages of a time window rather than token counts ---------------------------

const pad = (value) => String(value).padStart(2, "0");
const number = (value) => (typeof value === "number" ? value.toLocaleString("en-US") : "unknown");
const dayString = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
// The calendar day that is `offset` days before today, in local time.
const localDay = (offset = 0) => {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  return dayString(date);
};

function until(epochSeconds) {
  const minutes = Math.round((epochSeconds * 1000 - Date.now()) / 60_000);
  if (minutes <= 0) return "now";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return [days && `${days} d`, hours && `${hours} h`, minutes % 60 && `${minutes % 60} m`]
    .filter(Boolean)
    .join(" ");
}

const windowValue = (window) =>
  typeof window?.usedPercent === "number"
    ? `${window.usedPercent}% used${window.resetsAt ? `, resets in ${until(window.resetsAt)}` : ""}`
    : "not available";

function windowLine(label, window) {
  if (typeof window?.usedPercent !== "number") return `${label}: not available`;
  const date = window.resetsAt ? new Date(window.resetsAt * 1000) : null;
  const at = date ? ` on ${dayString(date)} at ${pad(date.getHours())}:${pad(date.getMinutes())} (in ${until(window.resetsAt)})` : "";
  return `${label}: ${window.usedPercent}% used${at ? `, resets${at}` : ""}`;
}

/** The windows, plan and credits of one `account/rateLimits/read` result, in the shape the bridge prints. */
function usageSnapshot(result) {
  const plan = result?.rateLimits ?? Object.values(result?.rateLimitsByLimitId ?? {})[0];
  if (!plan) return null;
  return {
    planType: plan.planType ?? "unknown",
    blocked: result.ordinaryUsageAllowed === false ? plan.rateLimitReachedType ?? true : false,
    spendControlReached: Boolean(plan.spendControlReached),
    credits: plan.credits?.hasCredits ? String(plan.credits.balance) : null,
    creditsUnlimited: Boolean(plan.credits?.unlimited),
    resetCredits: typeof result.rateLimitResetCredits?.availableCount === "number" ? result.rateLimitResetCredits.availableCount : null,
    windows: [
      ["5-hour window", plan.primary],
      ["Weekly window", plan.secondary],
    ],
  };
}

let lastUsage = { at: 0, value: null };

/** The current plan usage, or null when it cannot be read. Readings are reused only while `maxAgeMs` allows it. */
async function planUsage({ maxAgeMs = 0 } = {}) {
  if (Date.now() - lastUsage.at < maxAgeMs) return lastUsage.value;
  const at = Date.now();
  let value = null;
  try {
    const { limits } = await accountUsage(await resolveCodex(), { includeTokens: false });
    if (!limits.error) value = usageSnapshot(limits.result);
  } catch {
    value = null;
  }
  if (value) lastUsage = { at, value };
  return value;
}

function usageSummary(before, after) {
  if (!after) return "Plan usage: not available right now.";
  const parts = after.windows.map(([label, window]) => {
    const was = before?.windows.find(([other]) => other === label)?.[1]?.usedPercent;
    const changed =
      typeof was === "number" && typeof window?.usedPercent === "number" && was !== window.usedPercent
        ? ` (was ${was}% before this call)`
        : "";
    return `${label} ${windowValue(window)}${changed}`;
  });
  return `Plan usage: ${parts.join("; ")}.`;
}

// Tokens of today and of the last seven days, from the per-day buckets of the usage report.
// The report lags behind: today is null until its bucket shows up.
function recentTokens(buckets) {
  const byDay = new Map((buckets ?? []).map((bucket) => [bucket.startDate, bucket.tokens ?? 0]));
  let week = 0;
  for (let offset = 0; offset < 7; offset += 1) week += byDay.get(localDay(offset)) ?? 0;
  return { today: byDay.has(localDay()) ? byDay.get(localDay()) : null, week };
}

// --- Execution: Codex works in a git worktree that the bridge creates and commits --------------------

// Worktrees of the bridge sit outside the repositories they belong to, one directory per job.
const WORKTREE_ROOT =
  (process.env.CODEX_BRIDGE_WORKTREE_ROOT ?? "").trim() ||
  path.join(os.homedir(), ".codex-bridge", "worktrees");
const MAX_RUN_MS = 3_600_000;
const CHANGED_FILES_SHOWN = 30;

function git(cwd, ...args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  const detail = (result.stderr || result.stdout || result.error?.message || "").trim().slice(-300);
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} in ${cwd}: ${detail || "failed"}`);
  return result.stdout.trim();
}

const repositoryOf = (directory) => {
  try {
    return git(directory, "rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
};

const isBridgeWorktree = (directory) => {
  const base = path.resolve(WORKTREE_ROOT).toLowerCase();
  // The boundary of the last path component counts: a neighbour such as "worktrees-other" is not one of ours.
  return path.resolve(directory).toLowerCase().startsWith(base + path.sep);
};

// The main repository a linked worktree belongs to; for an ordinary checkout it is the checkout itself.
function mainRepositoryOf(directory) {
  return path.dirname(git(directory, "rev-parse", "--path-format=absolute", "--git-common-dir"));
}

// What a follow-up needs to know about the worktree it continues in. Its starting commit is no longer known.
function worktreeInfo(directory) {
  try {
    const branch = git(directory, "branch", "--show-current") || null;
    return { repo: mainRepositoryOf(directory), worktree: directory, branch, baseCommit: null, baseBranch: null };
  } catch {
    return null;
  }
}

// A branch name has to be plain ASCII: "Добавить скидку" becomes "dobavit-skidku".
const CYRILLIC = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
  х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

function slugOf(value) {
  const latin = Array.from(String(value).toLowerCase(), (char) => CYRILLIC[char] ?? char).join("");
  return latin.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "task";
}

/** A worktree on a new branch, started from the committed HEAD of the repository. */
function createWorktree(repo, slug, key) {
  const toplevel = repositoryOf(repo);
  if (!toplevel) {
    throw new ToolError(`"${repo}" is not a git repository, so a worktree cannot be created. Use where "in-place".`);
  }
  let baseCommit;
  try {
    baseCommit = git(toplevel, "rev-parse", "HEAD");
  } catch {
    throw new ToolError(
      `"${toplevel}" has no commits yet, so there is nothing to branch a worktree from. Commit first, or use where "in-place".`,
    );
  }
  const branch = `codex/${slug}-${key}`;
  const worktree = path.join(WORKTREE_ROOT, `${path.basename(toplevel)}-${slug}-${key}`);
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(toplevel, "worktree", "add", "-q", "-b", branch, worktree, baseCommit);
  return {
    repo: toplevel,
    worktree,
    branch,
    baseCommit,
    baseBranch: git(toplevel, "branch", "--show-current") || null,
  };
}

const commitMessage = (job) => {
  const subject = job.spec.objective.split(/\r?\n/)[0].trim().slice(0, 72) || "Codex task";
  return `${subject}\n\nDelegated to Codex (${job.model ?? "the default model"}) through codex-bridge.\nThread: ${job.threadId ?? "unknown"}`;
};

// What the job left behind, from git's point of view. Only a successful run gets committed.
function collectChanges(job, status) {
  const directory = job.spec.cwd;
  if (!repositoryOf(directory)) {
    return {
      text: `Not a git repository, so file changes are not listed. Codex worked in ${directory}.`,
      committed: false,
    };
  }
  const statusLines = git(directory, "status", "--porcelain").split("\n").filter(Boolean);
  let commit = null;
  if (status === "completed" && job.spec.commit && statusLines.length) {
    git(directory, "add", "-A");
    git(directory, "commit", "-q", "-m", commitMessage(job));
    // A job that started its own worktree is measured from its base commit; a follow-up made one more commit.
    const range = job.place?.baseCommit ? `${job.place.baseCommit}..HEAD` : "HEAD~1..HEAD";
    const stat = git(directory, "diff", "--shortstat", range);
    commit = git(directory, "log", "-1", "--format=%h %s") + (stat ? ` (${stat})` : "");
  }
  const text = commit
    ? `Commit: ${commit}.`
    : statusLines.length
      ? `Uncommitted changes (${statusLines.length} file(s)):\n${statusLines.slice(0, CHANGED_FILES_SHOWN).join("\n")}${
          statusLines.length > CHANGED_FILES_SHOWN ? `\n… and ${statusLines.length - CHANGED_FILES_SHOWN} more` : ""
        }`
      : "No files changed.";
  return { text, committed: Boolean(commit) };
}

function describeChanges(job) {
  const place = job.place;
  const lines = [];
  if (place) {
    const base = place.baseBranch ?? place.baseCommit?.slice(0, 7);
    lines.push(`Worktree: ${place.worktree}`, `Branch: ${place.branch}${base ? `, based on ${base}` : ""}`);
  } else {
    lines.push(`Worked in: ${job.spec.cwd}`);
  }
  lines.push(job.changes.text);
  if (place && place.branch && job.changes.committed) {
    const base = place.baseBranch ?? place.baseCommit;
    const review = base
      ? `review with codex_review (cwd = the worktree, scope "branch", base "${base}"); `
      : "";
    lines.push(
      `Next: ${review}merge with: git -C "${place.repo}" merge ${place.branch}; ` +
        `then remove the worktree: git -C "${place.repo}" worktree remove "${place.worktree}" and git -C "${place.repo}" branch -d ${place.branch}.`,
    );
  }
  return lines.join("\n");
}

// --- Jobs ---------------------------------------------------------------------------------------

const jobs = new Map();
// Calls waiting on a job, by JSON-RPC request id, so that a cancelled call can stop its job.
const waiting = new Map();
// Where the execution threads of this session work, so that a follow-up reports on the right directory.
const threadDirectories = new Map();
let running = 0;
let serial = 0;

function startJob(spec) {
  serial += 1;
  const job = {
    id: `cb-${serial}-${randomUUID().slice(0, 8)}`,
    kind: spec.kind,
    model: spec.model ?? null,
    spec,
    status: "queued",
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    threadId: null,
    commands: 0,
    activity: null,
    sandboxBlocked: false,
    message: null,
    usage: null,
    usageBefore: null,
    usageAfter: null,
    error: null,
    stderr: "",
    timeoutMs: spec.timeoutMs ?? JOB_TIMEOUT_MS,
    ran: false,
    place: null,
    changes: null,
    cancelWanted: false,
    stop: null,
    scratch: null,
  };
  job.completion = new Promise((resolve) => {
    job.settle = resolve;
  });
  jobs.set(job.id, job);
  pump();
  return job;
}

function pump() {
  for (const job of jobs.values()) {
    if (running >= MAX_CONCURRENT) return;
    if (job.status !== "queued") continue;
    running += 1;
    job.status = "running";
    job.startedAt = Date.now();
    execute(job)
      .catch((error) => {
        job.error = error.message;
        finish(job, "failed");
      })
      .finally(() => {
        running -= 1;
        pump();
      });
  }
}

async function execute(job) {
  const launch = await resolveCodex();
  // Scratch files stay outside the project so that a review never sees them as part of the change.
  const scratch = await mkdtemp(path.join(os.tmpdir(), "codex-bridge-"));
  job.scratch = scratch;
  let status;
  try {
    // An execution job first gets the directory it works in: a new worktree, or the directory of its thread.
    if (job.spec.prepare) await job.spec.prepare(job);
    // Read before Codex starts, so that the report can show what the job consumed. Reading costs no quota.
    job.usageBefore = await planUsage({ maxAgeMs: USAGE_REUSE_MS });
    job.ran = true;
    status = await perform(job, launch, path.join(scratch, "last-message.md"));
    job.usageAfter = await planUsage();
    if (job.kind === "run") {
      try {
        job.changes = collectChanges(job, status);
      } catch (error) {
        job.changes = { text: `The changes could not be listed: ${error.message}`, committed: false };
      }
    }
  } finally {
    // Cleanup must finish before the job is settled: its reply can make the host close this server.
    await rm(scratch, { recursive: true, force: true });
    job.scratch = null;
  }
  finish(job, status);
}

async function perform(job, launch, outputFile) {
  const run = runCodex(launch, {
    cwd: job.spec.cwd,
    argv: job.spec.arguments(outputFile),
    input: job.spec.input,
    timeoutMs: job.timeoutMs,
    onEvent: (event) => observe(job, event),
  });
  job.stop = run.cancel;
  if (job.cancelWanted) run.cancel();
  const outcome = await run;
  job.stderr = outcome.stderr;
  if (WINDOWS_SANDBOX_FAILURE.test(outcome.stderr)) job.sandboxBlocked = true;
  if (outcome.cancelRequested) return "cancelled";
  if (outcome.timedOut) {
    job.error = `Codex did not finish within ${Math.round(job.timeoutMs / 1000)} s and was stopped.`;
    return "timeout";
  }
  if (outcome.spawnError) {
    job.error = `Codex could not be started: ${outcome.spawnError}`;
    return "failed";
  }
  if (outcome.exitCode !== 0) {
    job.error ||= `Codex exited with code ${outcome.exitCode}.`;
    return "failed";
  }
  job.message = (await readLastMessage(outputFile)) ?? job.message;
  if (!job.message) {
    job.error ||= "Codex finished without a final message.";
    return "failed";
  }
  return "completed";
}

// Codex runs its commands through a shell; only the command itself is worth showing.
function commandSummary(command) {
  const payload = /-Command\s+(['"]?)([\s\S]*?)\1\s*$/.exec(command)?.[2] ?? command;
  return shortened(payload);
}

// On Windows the elevated sandbox grants a write ACE to the directory it works in before every task. A directory
// (or its .git) owned by another account leaves the grant refused, no write access left, and every change fails
// while reads keep working. Codex then dies without a final message or reports failed writes, so the bridge
// watches for these markers to name the cause and the repair itself.
const WINDOWS_SANDBOX_FAILURE = /helper_unknown_error|setup refresh had errors|windows sandbox failed|Failed to write file/i;

function sandboxNote(job) {
  const directory = job.spec.cwd;
  return (
    "Windows: the Codex sandbox could not grant itself write access to " + directory +
    ", so changes failed while reads kept working — most likely the directory or its .git is owned by a " +
    "leftover account or SID from another machine. To repair, run as administrator: " +
    `takeown /F "${directory}" and takeown /F "${directory}\\.git"` +
    ", then start the task again. `codex doctor` reports the same failure as sandbox provisioning."
  );
}

function observe(job, event) {
  // Broken commands carry the sandbox failure in their payloads, so the cause is known even when Codex finishes.
  if (!job.sandboxBlocked && WINDOWS_SANDBOX_FAILURE.test(JSON.stringify(event))) job.sandboxBlocked = true;
  if (event.type === "thread.started") {
    job.threadId = event.thread_id ?? job.threadId;
    if (job.kind === "run" && job.threadId) threadDirectories.set(job.threadId, job.spec.cwd);
  }
  if (event.type === "turn.completed" && event.usage) job.usage = event.usage;
  // Codex reports a failed turn as {type:"turn.failed", error:{message}} and other problems as {type:"error", message}.
  if (event.type === "turn.failed" || event.type === "error") {
    const message = typeof event.error === "string" ? event.error : event.error?.message;
    job.error = message ?? event.message ?? job.error;
  }
  if (event.type === "item.started") {
    const item = event.item ?? {};
    if (item.type === "command_execution" && typeof item.command === "string") {
      job.activity = commandSummary(item.command);
    }
  }
  if (event.type === "item.completed") {
    const item = event.item ?? {};
    if (item.type === "command_execution") job.commands += 1;
    // Interim messages are the most telling sign of life; the final one is kept in case the output file is missing.
    if (item.type === "agent_message" && typeof item.text === "string") {
      job.message = item.text;
      if (item.phase === "commentary") job.activity = shortened(item.text);
    }
  }
}

function finish(job, status) {
  if (job.finishedAt) return;
  // A run that never completed leaves nothing worth keeping: its worktree is discarded with its branch.
  if (status !== "completed" && job.place) discardWorktree(job);
  job.status = status;
  job.finishedAt = Date.now();
  for (const [id, other] of jobs) {
    if (jobs.size <= KEEP_FINISHED) break;
    if (other.finishedAt && other !== job) jobs.delete(id);
  }
  job.settle();
}

function cancelJob(job) {
  if (job.finishedAt) return;
  if (job.status === "queued") return finish(job, "cancelled");
  job.cancelWanted = true;
  job.stop?.();
}

async function waitFor(job, waitMs, context) {
  if (job.finishedAt) return;
  const call = { job, wake: null };
  waiting.set(context.requestId, call);
  let timer;
  let ticker;
  try {
    await Promise.race([
      job.completion,
      new Promise((resolve) => {
        call.wake = resolve;
        timer = setTimeout(resolve, waitMs);
        if (context.progressToken !== undefined) {
          ticker = setInterval(() => report(job, context), PROGRESS_EVERY_MS);
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    clearInterval(ticker);
    if (waiting.get(context.requestId) === call) waiting.delete(context.requestId);
  }
}

function liveState(job) {
  const runningFor = `running: ${elapsedSeconds(job)} s, ${job.commands} command(s) run`;
  return `${job.status === "queued" ? "queued" : runningFor}${job.activity ? `. Now: ${job.activity}` : ""}`;
}

// Progress keeps the host from timing out a long call; the token comes from the call itself.
function report(job, context) {
  context.send({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken: context.progressToken,
      progress: elapsedSeconds(job),
      message: `Codex ${job.kind} is ${liveState(job)}`,
    },
  });
}

// A call that timed out on the host side keeps its job, so the work is not lost; a deliberate stop ends it.
export function onCancel(method, params) {
  if (method !== "notifications/cancelled") return;
  const call = waiting.get(params?.requestId);
  if (!call) return;
  if (!/timed?\s?out|-32001/i.test(String(params?.reason ?? ""))) cancelJob(call.job);
  call.wake?.();
}

export function shutdown() {
  for (const job of jobs.values()) {
    cancelJob(job);
    // The server exits right after this, so the cleanup of a job that never finished runs in place.
    if (!job.finishedAt && job.place) discardWorktree(job);
    if (job.scratch) rmSync(job.scratch, { recursive: true, force: true });
  }
}

/**
 * Removes the worktree of a run that produced no commit, and the branch made for it. A follow-up's directory is
 * left alone: it was not created here and may hold the committed work of an earlier job.
 */
function discardWorktree(job) {
  const place = job.place;
  if (!place?.worktree || !place.branch || !place.baseCommit) return;
  try {
    if (git(place.repo, "rev-parse", "--verify", `${place.branch}^{commit}`) !== place.baseCommit) return;
    git(place.repo, "worktree", "remove", "--force", place.worktree);
    git(place.repo, "branch", "-D", place.branch);
  } catch (error) {
    process.stderr.write(`[codex-bridge] the worktree of ${job.id} stayed behind: ${error.message}\n`);
    return;
  }
  job.place = null;
}

// --- Results ------------------------------------------------------------------------------------

function elapsedSeconds(job) {
  return Math.max(0, Math.round(((job.finishedAt ?? Date.now()) - (job.startedAt ?? job.createdAt)) / 1000));
}

function describeTokenUsage(usage) {
  if (!usage?.input_tokens) return null;
  const parts = [`${usage.input_tokens} input tokens`];
  if (usage.cached_input_tokens) parts.push(`${usage.cached_input_tokens} cached`);
  if (usage.output_tokens) parts.push(`${usage.output_tokens} output`);
  return parts.join(", ");
}

// The text is for the agent. `data` says the same for machines; the session panel reads it.
const textResult = (text, isError = false, data) => ({
  content: [{ type: "text", text }],
  ...(data === undefined ? {} : { structuredContent: data }),
  isError,
});

// The plan windows as the panel draws them: null where Codex reported nothing.
function windowPercents(snapshot) {
  if (!snapshot) return null;
  return { fiveHour: snapshot.windows[0][1]?.usedPercent ?? null, weekly: snapshot.windows[1][1]?.usedPercent ?? null };
}

/** One job as the session panel shows it. The result text is added only where the panel unfolds a job. */
export function jobView(job, { result = false } = {}) {
  const view = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    model: job.model,
    title: job.spec.title,
    directory: job.spec.cwd,
    threadId: job.threadId,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    elapsedSeconds: elapsedSeconds(job),
    commands: job.commands,
    activity: job.status === "running" ? job.activity : null,
    usageBefore: windowPercents(job.usageBefore),
    usageAfter: windowPercents(job.usageAfter),
    tokens: job.usage?.input_tokens
      ? {
          input: job.usage.input_tokens,
          cached: job.usage.cached_input_tokens ?? 0,
          output: job.usage.output_tokens ?? 0,
        }
      : null,
    branch: job.place?.branch ?? null,
    worktree: job.place?.worktree ?? null,
    committed: job.changes?.committed ?? null,
    error: job.status === "completed" ? null : (job.error ?? null),
  };
  if (result) {
    view.result =
      job.status === "completed"
        ? job.message
        : ([job.error, job.stderr].filter(Boolean).join("\n\n") || null);
    view.changes = job.changes?.text ?? null;
  }
  return view;
}

function format(job) {
  const identity = `job ${job.id}${job.threadId ? `, thread ${job.threadId}` : ""}`;
  const worktree = job.place ? ` Worktree: ${job.place.worktree}.` : "";
  const data = { job: jobView(job, { result: true }) };
  if (job.status === "queued" || job.status === "running") {
    return textResult(
      `Codex ${job.kind} is ${liveState(job)} (${identity}).${worktree} Call codex_job with this job_id to wait for the result.`,
      false,
      data,
    );
  }
  const running = job.status === "completed" ? "finished" : job.status;
  const meta = [
    `Codex ${job.kind} ${running} in ${elapsedSeconds(job)} s`,
    identity,
    job.model ? `model ${job.model}` : null,
    job.commands ? `${job.commands} command(s) run` : null,
    describeTokenUsage(job.usage),
  ]
    .filter(Boolean)
    .join(", ");
  const body =
    job.status === "completed"
      ? job.message
      : [job.error, job.stderr].filter(Boolean).join("\n\n");
  const hints = [
    job.status === "completed" && job.kind === "plan" && job.threadId
      ? "Pass this thread_id to codex_plan to refine the plan in the same conversation."
      : null,
    job.status === "completed" && job.kind === "run" && job.threadId
      ? "Pass this thread_id to codex_run to continue in the same directory."
      : null,
  ].filter(Boolean);
  const changes = job.changes ? `\n\nChanges:\n${describeChanges(job)}` : "";
  const sandbox = job.sandboxBlocked ? `\n\n${sandboxNote(job)}` : "";
  // Quota is reported once Codex has actually been started; a job refused before that consumed nothing.
  const usage = job.ran ? `\n\n${usageSummary(job.usageBefore, job.usageAfter)}` : "";
  return textResult(
    `${meta}.${body ? `\n\n${body}` : ""}${changes}${hints.length ? `\n\n${hints.join(" ")}` : ""}${sandbox}${usage}`,
    job.status !== "completed",
    data,
  );
}

function listJobs() {
  const entries = [...jobs.values()].reverse();
  const data = { jobs: entries.map((job) => jobView(job)) };
  if (!entries.length) return textResult("No Codex bridge jobs in this session yet.", false, data);
  const lines = entries.map((job) => {
    const state = job.finishedAt ? `${job.status}, ${elapsedSeconds(job)} s` : liveState(job);
    const where = job.place ? ` on ${job.place.branch}` : "";
    return `- ${job.id}: ${job.kind}${job.model ? ` [${job.model}]` : ""}${where} ${state} — ${job.spec.title}`;
  });
  return textResult(`Codex bridge jobs, newest first:\n${lines.join("\n")}`, false, data);
}

// --- Codex command lines ------------------------------------------------------------------------

const effortArguments = (effort) => (effort ? ["-c", `model_reasoning_effort="${effort}"`] : []);
const modelArguments = (model) => (model ? ["-m", model] : []);
// Nobody can answer an approval prompt here, so Codex rejects them outright instead of warning about it.
const unattended = ["-c", 'approval_policy="never"'];

// The prompt is always the last argument (`-`, read from stdin), so it never crosses a shell.
function planArguments({ cwd, threadId, effort, model }) {
  const output = (file) => [
    "--json",
    "-o",
    file,
    ...unattended,
    ...modelArguments(model),
    ...effortArguments(effort),
  ];
  // A resumed thread has no --cd or --sandbox flags of its own; the process cwd and config cover them.
  return threadId
    ? (file) => ["exec", "resume", threadId, ...output(file), "-c", 'sandbox_mode="read-only"', "-"]
    : (file) => [
        "exec",
        ...output(file),
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--cd",
        cwd,
        "-",
      ];
}

// Codex's built-in review takes the change either from a git flag or from custom instructions, never both.
// Without guidance the flag pins the scope; with guidance the instructions name the scope themselves.
function reviewArguments({ range, effort, model }) {
  return (file) => [
    "exec",
    "review",
    ...range,
    "--json",
    "--ephemeral",
    "-c",
    'sandbox_mode="read-only"',
    "-o",
    file,
    ...unattended,
    ...modelArguments(model),
    ...effortArguments(effort),
    ...(range.length ? [] : ["-"]),
  ];
}

// Execution needs write access. Codex cannot write the shared .git directory from inside a linked worktree,
// which is one more reason for the bridge to do the committing.
function runArguments({ cwd, threadId, effort, model, allowNetwork }) {
  const output = (file) => [
    "--json",
    "-o",
    file,
    ...unattended,
    ...modelArguments(model),
    ...effortArguments(effort),
  ];
  const network = allowNetwork ? ["-c", "sandbox_workspace_write.network_access=true"] : [];
  // A resumed thread works in its own directory whatever the process cwd is.
  return threadId
    ? (file) => ["exec", "resume", threadId, ...output(file), "-c", 'sandbox_mode="workspace-write"', ...network, "-"]
    : (file) => [
        "exec",
        ...output(file),
        "--sandbox",
        "workspace-write",
        "--skip-git-repo-check",
        "--cd",
        cwd,
        ...network,
        "-",
      ];
}

function reviewRange(scope, base, commit) {
  if (scope === "uncommitted") return ["--uncommitted"];
  if (scope === "branch") return ["--base", base];
  if (scope === "commit") return ["--commit", commit];
  return [];
}

// --- Tools --------------------------------------------------------------------------------------

const cwdSchema = {
  type: "string",
  description: "Absolute path of the project directory Codex works in. Codex can read it but not change it.",
};
const effortSchema = {
  type: "string",
  enum: EFFORTS,
  description:
    "Reasoning effort for this call. It has to be one of the efforts the chosen model supports (codex_status lists them). " +
    "Omit it to use the plugin setting, or else the Codex config.",
};
const modelSchema = {
  type: "string",
  description:
    "Model for this call, given by its id, for example gpt-6.3-astra or gpt-6-luna. Omit it to use the plugin setting, " +
    "or else the model from the Codex config. codex_status lists the available models with their efforts.",
};
const waitSchema = {
  type: "integer",
  minimum: 0,
  description: `Milliseconds to wait for Codex before the call returns with status "pending" and a job_id. Default ${DEFAULT_WAIT_MS}.`,
};

async function finishCall(job, args, context) {
  const requested = milliseconds(args, "wait_ms", DEFAULT_WAIT_MS, MAX_WAIT_MS);
  const waitMs = context.progressToken === undefined ? Math.min(requested, UNNOTIFIED_WAIT_MS) : requested;
  await waitFor(job, waitMs, context);
  return format(job);
}

const TOOLS = [
  {
    name: "codex_status",
    description:
      "Check the Codex bridge without spending model quota: whether Codex CLI is found and logged in, which model and effort " +
      "planning, review and execution use by default (plugin settings, else the Codex config), and which models the account can choose. " +
      "Call this before the first delegation in a session, to pick a model, or when a Codex call fails.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Check Codex CLI and list models", readOnlyHint: true },
    async run() {
      const status = await codexStatus();
      if (!status.found) {
        return textResult(status.message, true, { found: false, loggedIn: false, message: status.message });
      }
      const { models, error } = await currentCatalog();
      const choices = await defaultChoices(models);
      const lines = [
        `Codex CLI ${status.version ?? "(version unknown)"} found via ${status.source}.`,
        status.loggedIn
          ? `Logged in: ${status.login}`
          : "Not logged in. Run `codex login` in a terminal, then call this again.",
        "",
        "Defaults, changeable in the session panel or in the plugin settings (Settings → Plugins → Codex Bridge):",
        ...describeDefaults(choices),
        "",
      ];
      if (models) {
        lines.push('Models for the "model" argument of codex_plan, codex_review and codex_run, with their efforts:');
        // A model that the user chose somewhere is named after the tasks that use it; the Codex default gets its own mark.
        const inUse = choices.map((choice) => [KIND_LABELS[choice.kind], choice.modelSource ? choice.model : null]);
        for (const entry of models.filter((item) => !item.hidden)) {
          const marks = [
            ...inUse.filter(([, id]) => id === entry.id).map(([use]) => use),
            entry.isDefault && "Codex default",
          ].filter(Boolean);
          const about = entry.description.trim();
          lines.push(
            `- ${entry.id}${marks.length ? ` (${marks.join(", ")})` : ""} — ${about ? `${about} ` : ""}Efforts: ${entry.efforts.join(", ")}.`,
          );
        }
      } else {
        lines.push(
          `The model list is unavailable right now (${error}), so a "model" argument is passed to Codex unchecked.`,
        );
      }
      return textResult(lines.join("\n"), !status.loggedIn, {
        found: true,
        loggedIn: status.loggedIn,
        version: status.version ?? null,
        source: status.source,
        login: status.login || null,
        defaults: choices,
        models: models
          ? models
              .filter((entry) => !entry.hidden)
              .map((entry) => ({
                id: entry.id,
                description: entry.description.trim(),
                isDefault: entry.isDefault,
                efforts: entry.efforts,
              }))
          : null,
        catalogError: error ?? null,
      });
    },
  },
  {
    name: "codex_usage",
    description:
      "Show the ChatGPT plan usage that Codex draws on, without spending quota: the 5-hour and weekly windows with their " +
      "reset times, rate-limit reset credits and token statistics (lifetime, busiest day, today, last 7 days). " +
      "Call it to judge whether a costly plan or review fits, or to explain a usage-limit failure.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Show Codex plan usage", readOnlyHint: true },
    async run() {
      // The same reading for machines: the session panel draws it.
      const data = { available: false, error: null, plan: null, tokens: null, tokenError: null };
      let launch;
      try {
        launch = await resolveCodex();
      } catch (error) {
        data.error = error.message;
        return textResult(error.message, true, data);
      }
      const { limits, tokens } = await accountUsage(launch);
      if (limits.error) {
        data.error = limits.error;
        return textResult(`Usage windows are not available: ${limits.error}`, true, data);
      }
      const snapshot = usageSnapshot(limits.result);
      const lines = [];
      if (snapshot) {
        data.available = true;
        data.plan = {
          type: snapshot.planType,
          blocked: snapshot.blocked,
          spendControlReached: snapshot.spendControlReached,
          credits: snapshot.credits,
          creditsUnlimited: snapshot.creditsUnlimited,
          resetCredits: snapshot.resetCredits,
          windows: snapshot.windows.map(([label, window], index) => ({
            id: index === 0 ? "fiveHour" : "weekly",
            usedPercent: window?.usedPercent ?? null,
            windowMinutes: window?.windowDurationMins ?? null,
            resetsAt: window?.resetsAt ?? null,
          })),
        };
        lines.push(`ChatGPT plan: ${snapshot.planType}`);
        for (const [label, window] of snapshot.windows) lines.push(windowLine(label, window));
        if (snapshot.credits) lines.push(`Purchased credits left: ${snapshot.credits}`);
        if (snapshot.blocked) {
          lines.push(
            `Ordinary usage is blocked right now${typeof snapshot.blocked === "string" ? ` (limit reached: ${snapshot.blocked})` : ""}.`,
          );
        }
      } else {
        lines.push("Usage windows are not available. Is Codex logged in with a ChatGPT account?");
      }
      if (typeof snapshot?.resetCredits === "number") {
        lines.push(`Rate-limit reset credits available: ${snapshot.resetCredits}`);
      }
      if (tokens.error) {
        data.tokenError = tokens.error;
        lines.push(`Token statistics are not available: ${tokens.error}`);
      } else {
        const summary = tokens.result?.summary ?? {};
        const recent = recentTokens(tokens.result?.dailyUsageBuckets);
        data.tokens = {
          lifetime: summary.lifetimeTokens ?? null,
          busiestDay: summary.peakDailyTokens ?? null,
          today: recent.today,
          week: recent.week,
        };
        const today = recent.today === null ? "not reported yet" : number(recent.today);
        lines.push(
          `Tokens: ${number(summary.lifetimeTokens)} lifetime; busiest day ${number(summary.peakDailyTokens)}; ` +
            `today ${today}; last 7 reported days ${number(recent.week)}.`,
        );
      }
      return textResult(lines.join("\n"), !snapshot, data);
    },
  },
  {
    name: "codex_defaults",
    description:
      "Show or change the model and reasoning effort that planning, review and execution use by default. " +
      "Without arguments it reports all three choices; with kind alone, that one. With kind and a model and/or effort " +
      "it saves the choice, checked against the model list of the account; a null hands that field back to Codex. " +
      "reset: true drops the saved choice, so the plugin settings rule again. The session panel saves its dropdowns " +
      "here, and a saved choice survives sessions and beats the plugin settings.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "Which task kind: plan, review or run." },
        model: { type: ["string", "null"], description: "Model id to save for this kind, or null to let Codex pick." },
        effort: {
          type: ["string", "null"],
          enum: [...EFFORTS, null],
          description: "Reasoning effort to save for this kind, or null to let the model pick.",
        },
        reset: { type: "boolean", description: "Drop the saved choice of this kind." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Set default models for Codex tasks" },
    // Saves go one after another, so that two quick dropdown changes cannot overwrite each other.
    async run(args) {
      const done = defaultsQueue.then(() => settleDefaults(args));
      defaultsQueue = done.catch(() => {});
      return done;
    },
  },
  {
    name: "codex_plan",
    description:
      "Ask Codex (OpenAI) to explore the project read-only and return an implementation plan, or to refine an earlier plan when thread_id is given. " +
      "Codex reads the repository itself but does not see this conversation, so put every constraint into context. " +
      "Slow: from about a minute to several minutes. Returns the plan, token usage, a thread_id for follow-ups and the plan usage afterwards.",
    inputSchema: {
      type: "object",
      properties: {
        objective: {
          type: "string",
          description: "What must be achieved. With thread_id: the request that refines the earlier plan.",
        },
        context: {
          type: "string",
          description:
            "What Codex cannot learn from the code: constraints, decisions already made, project rules, work already done.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Files or directories to start from, relative to cwd.",
        },
        cwd: cwdSchema,
        thread_id: {
          type: "string",
          description: "thread_id of an earlier codex_plan result, to continue that planning conversation.",
        },
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate planning to Codex" },
    async run(args, context) {
      const cwd = await directory(args);
      const objective = text(args, "objective", { required: true });
      const threadId = text(args, "thread_id");
      const { model, effort } = await settleChoice("plan", args);
      const job = startJob({
        kind: "plan",
        model,
        title: threadId ? `follow-up: ${objective}` : objective,
        cwd,
        input: planPrompt({
          objective,
          context: text(args, "context"),
          paths: threadId ? undefined : list(args, "paths"),
          followUp: Boolean(threadId),
        }),
        arguments: planArguments({ cwd, threadId, effort, model }),
      });
      return finishCall(job, args, context);
    },
  },
  {
    name: "codex_review",
    description:
      "Ask Codex (OpenAI) to review code read-only and to report only findings it confirmed in the code, most severe first " +
      "(labelled [P0] to [P3]). Git scopes use Codex's built-in review; " +
      'scope "files" reviews the listed files as they are. Slow: from about half a minute to several minutes. ' +
      "Returns the findings and the plan usage afterwards.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: cwdSchema,
        scope: {
          type: "string",
          enum: SCOPES,
          description:
            "What to review: uncommitted changes, the current branch against base, one commit, or listed files as they are.",
        },
        base: { type: "string", description: 'For scope "branch": the base branch or ref to compare with.' },
        commit: { type: "string", description: 'For scope "commit": the commit whose changes are reviewed.' },
        paths: {
          type: "array",
          items: { type: "string" },
          description: 'For scope "files": the files to review, relative to cwd.',
        },
        criteria: {
          type: "string",
          description:
            "What the change is supposed to do, as a checkable statement. The reviewer reports whether the code meets it.",
        },
        focus: {
          type: "string",
          description: "Specific risks to verify, for example error handling, concurrency or a changed contract.",
        },
        context: {
          type: "string",
          description:
            "Anything else the reviewer must know: test results, known limitations, deliberate decisions.",
        },
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["cwd", "scope"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate code review to Codex" },
    async run(args, context) {
      const cwd = await directory(args);
      const scope = choice(args, "scope", SCOPES, { required: true });
      const { model, effort } = await settleChoice("review", args);
      const review = {
        criteria: text(args, "criteria"),
        focus: text(args, "focus"),
        context: text(args, "context"),
      };
      let input;
      let arguments_;
      let title;
      if (scope === "files") {
        const paths = list(args, "paths");
        if (!paths) throw new ToolError('scope "files" needs a non-empty "paths" list.');
        input = filesReviewPrompt({ ...review, paths });
        arguments_ = (file) => [
          "exec",
          "--json",
          "--ephemeral",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          "--cd",
          cwd,
          "-o",
          file,
          ...unattended,
          ...modelArguments(model),
          ...effortArguments(effort),
          "-",
        ];
        title = `files: ${paths.join(", ")}`;
      } else {
        const base = scope === "branch" ? text(args, "base", { required: true }) : undefined;
        const commit = scope === "commit" ? text(args, "commit", { required: true }) : undefined;
        const guided = Object.values(review).some(Boolean);
        input = guided ? reviewInstructions({ ...review, scope: describeScope(scope, base, commit) }) : "";
        arguments_ = reviewArguments({ range: guided ? [] : reviewRange(scope, base, commit), effort, model });
        title = scope === "branch" ? `branch against ${base}` : scope === "commit" ? `commit ${commit}` : scope;
      }
      const job = startJob({ kind: "review", model, title, cwd, input, arguments: arguments_ });
      return finishCall(job, args, context);
    },
  },
  {
    name: "codex_run",
    description:
      "Ask Codex (OpenAI) to carry out a task and change files. This is the only bridge tool that writes. " +
      "By default the work happens in a new git worktree on its own branch (codex/…), created from the committed HEAD, " +
      "and after a successful run the bridge commits the result there: the working tree of the project is not touched, " +
      'and its uncommitted changes are not visible to Codex. where "in-place" lets Codex edit the project directory ' +
      "itself, so use it only when the user asked for that. A follow-up (thread_id) continues in the directory of its " +
      "thread. Slow: minutes. Returns what Codex did, the commit or the changed files, how to review and merge, and the plan usage.",
    inputSchema: {
      type: "object",
      properties: {
        objective: {
          type: "string",
          description: "The task. With thread_id: the request that continues the earlier execution.",
        },
        context: {
          type: "string",
          description:
            "What Codex cannot learn from the code: constraints, decisions already made, project rules, the definition of done.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Files or directories to start from, relative to cwd.",
        },
        cwd: cwdSchema,
        where: {
          type: "string",
          enum: ["worktree", "in-place"],
          description:
            'worktree (default): a new git worktree and branch. "in-place": the project directory itself, only on the explicit request of the user. Ignored for a follow-up.',
        },
        thread_id: {
          type: "string",
          description: "thread_id of an earlier codex_run result, to continue that execution where it happened.",
        },
        allow_network: {
          type: "boolean",
          description: "Let Codex reach the network, for example to install dependencies. Default false.",
        },
        commit: {
          type: "boolean",
          description: "Commit the result after a successful run. Default true in a bridge worktree, false in-place.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 60_000,
          description: `Stop Codex after this many milliseconds. Default ${JOB_TIMEOUT_MS}.`,
        },
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate execution to Codex", readOnlyHint: false },
    async run(args, context) {
      const cwd = await directory(args);
      const objective = text(args, "objective", { required: true });
      const threadId = text(args, "thread_id");
      const { model, effort } = await settleChoice("run", args);
      const allowNetwork = boolean(args, "allow_network") ?? false;
      const askedCommit = boolean(args, "commit");
      const where = choice(args, "where", ["worktree", "in-place"]);
      const inPlace = where === "in-place";
      // Where Codex works is settled when the job starts: a new worktree, the project directory, or the directory of the thread.
      const prepare = async (job) => {
        if (threadId) {
          const known =
            threadDirectories.get(threadId) ??
            (await threadDirectory(await resolveCodex(), threadId).catch(() => null));
          if (known) job.spec.cwd = known;
          if (isBridgeWorktree(job.spec.cwd)) job.place = worktreeInfo(job.spec.cwd);
          job.spec.commit = askedCommit ?? Boolean(job.place);
          job.spec.arguments = runArguments({ cwd: job.spec.cwd, threadId, effort, model, allowNetwork });
          return;
        }
        if (inPlace) {
          job.spec.commit = askedCommit ?? false;
          job.spec.arguments = runArguments({ cwd, effort, model, allowNetwork });
          return;
        }
        const slug = slugOf(objective);
        job.place = createWorktree(cwd, slug, job.id.slice(-8));
        job.spec.commit = askedCommit ?? true;
        job.spec.cwd = job.place.worktree;
        job.spec.arguments = runArguments({ cwd: job.spec.cwd, effort, model, allowNetwork });
      };
      const title = threadId
        ? `follow-up: ${objective}`
        : inPlace
          ? `in-place: ${objective}`
          : objective;
      const job = startJob({
        kind: "run",
        model,
        objective,
        title,
        cwd,
        timeoutMs: Math.max(60_000, milliseconds(args, "timeout_ms", JOB_TIMEOUT_MS, MAX_RUN_MS)),
        input: runPrompt({
          objective,
          context: text(args, "context"),
          paths: threadId ? undefined : list(args, "paths"),
          followUp: Boolean(threadId),
        }),
        prepare,
      });
      return finishCall(job, args, context);
    },
  },
  {
    name: "codex_job",
    description:
      'Wait for a Codex bridge job that returned with status "pending" or "running", list the jobs of this session (omit job_id), ' +
      "or stop a running job (action cancel). Jobs live in the current session.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "The job to wait for or cancel. Omit it to list the jobs of this session." },
        action: {
          type: "string",
          enum: ["get", "cancel"],
          description: "get (default) waits for the job; cancel stops a running job.",
        },
        wait_ms: waitSchema,
      },
      additionalProperties: false,
    },
    annotations: { title: "Wait for, list or cancel Codex jobs", readOnlyHint: true },
    async run(args, context) {
      const jobId = text(args, "job_id");
      const action = choice(args, "action", ["get", "cancel"]) ?? "get";
      const waitMs = milliseconds(args, "wait_ms", DEFAULT_WAIT_MS, MAX_WAIT_MS);
      if (!jobId) {
        if (action === "cancel") throw new ToolError('Argument "job_id" is required to cancel a job.');
        return listJobs();
      }
      const job = jobs.get(jobId);
      if (!job) {
        throw new ToolError(`There is no job "${jobId}" in this session. Omit job_id to list the jobs.`);
      }
      if (action === "cancel") {
        cancelJob(job);
        await job.completion;
        return format(job);
      }
      await waitFor(job, context.progressToken === undefined ? Math.min(waitMs, UNNOTIFIED_WAIT_MS) : waitMs, context);
      return format(job);
    },
  },
];

export const listTools = () => TOOLS;

export async function callTool(name, args, context) {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) {
    const error = new Error(`Unknown tool: ${name}`);
    error.code = -32602;
    throw error;
  }
  try {
    return await tool.run(args ?? {}, context);
  } catch (error) {
    if (error instanceof ToolError) {
      return textResult(error.message, true);
    }
    throw error;
  }
}

// One saved choice at a time: the read of the settings file and the write that follows it must not interleave,
// so every codex_defaults call waits for the previous one.
let defaultsQueue = Promise.resolve();

async function settleDefaults(args) {
  const kinds = args.kind === undefined ? KINDS : [choice(args, "kind", KINDS, { required: true })];
  const reset = boolean(args, "reset") ?? false;
  const askedModel = args.model === undefined ? undefined : args.model === null ? null : text(args, "model", { required: true });
  const askedEffort =
    args.effort === undefined ? undefined : args.effort === null ? null : choice(args, "effort", EFFORTS, { required: true });
  if (reset && (askedModel !== undefined || askedEffort !== undefined)) {
    throw new ToolError('Use either "reset" or "model"/"effort", not both.');
  }
  const changing = reset || askedModel !== undefined || askedEffort !== undefined;
  if (changing && args.kind === undefined) {
    throw new ToolError('To change or reset a choice, name the "kind" it belongs to.');
  }

  let warnings = [];
  if (changing) {
    const kind = kinds[0];
    if (reset) {
      const without = storedChoices();
      delete without[kind];
      saveStoredChoices(without);
    } else {
      // The values must hold water before they are saved, the way settleChoice checks them before a job.
      const { models } = await currentCatalog();
      const selectable = models?.filter((entry) => !entry.hidden) ?? null;
      const saved = { ...storedChoices()[kind] };
      if (askedModel !== undefined) {
        saved.model = askedModel;
        if (askedModel && selectable && !selectable.some((entry) => entry.id === askedModel)) {
          throw new ToolError(
            `The model "${askedModel}" is not available to this account. Choose one of: ${selectable.map((entry) => entry.id).join(", ")}.`,
          );
        }
      }
          if (askedEffort !== undefined) saved.effort = askedEffort;
          if (saved.effort && selectable) {
            // The effort must fit the model the job would actually run with: the chain settleChoice resolves.
            const resolved = "model" in saved ? saved.model : envDefaults(kind).model;
            const chosen = resolved ?? (await codexDefaults()).model ?? models.find((entry) => entry.isDefault)?.id;
        const entry = chosen ? selectable.find((item) => item.id === chosen) : null;
        if (entry && !entry.efforts.includes(saved.effort)) {
          throw new ToolError(
            `Model ${chosen} does not support the effort "${saved.effort}". Its efforts: ${entry.efforts.join(", ")}.`,
          );
        }
      }
      if (!selectable) warnings.push("the model list is unavailable, so the values are saved unchecked");
      const all = storedChoices();
      all[kind] = saved;
      saveStoredChoices(all);
    }
  }

  const { models, error } = await currentCatalog();
  const choices = await defaultChoices(models);
  const reported = choices.filter((item) => kinds.includes(item.kind));
  const lines = [];
  if (changing) {
    lines.push(reset ? `Dropped the saved choice for ${KIND_LABELS[kinds[0]]}.` : `Saved the choice for ${KIND_LABELS[kinds[0]]}.`);
    if (warnings.length) lines.push(`Warning: ${warnings.join("; ")}.`);
  }
  lines.push(...describeDefaults(reported));
  if (!models && !changing) {
    lines.push(`The model list is unavailable right now (${error}), so saved values were not checked against it.`);
  }
  return textResult(lines.join("\n"), false, {
    defaults: reported,
    models: models
      ? models
          .filter((entry) => !entry.hidden)
          .map((entry) => ({
            id: entry.id,
            description: entry.description.trim(),
            isDefault: entry.isDefault,
            efforts: entry.efforts,
          }))
      : null,
    catalogError: error ?? null,
  });
}
