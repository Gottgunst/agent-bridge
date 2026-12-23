// Tool definitions and the job registry of the bridge. Codex is the primary provider; Kimi Code CLI is the
// second one, selected per call, per task kind or by the kimi_* tools of the same surface.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexStatus, readLastMessage, resolveCodex, runCodex } from "./codex.mjs";
import {
  kimiArguments,
  kimiDefaults,
  kimiEnvironment,
  kimiModelCatalog,
  kimiModelTables,
  kimiSessionDirectory,
  kimiStatus,
  kimiUsage,
  resolveKimi,
} from "./kimi.mjs";
import { accountUsage, codexDefaults, modelCatalog, threadDirectory } from "./catalog.mjs";
import {
  describeScope,
  filesReviewPrompt,
  guidedReviewPrompt,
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
const PROVIDERS = ["codex", "kimi"];
const PROVIDER_LABELS = { codex: "Codex", kimi: "Kimi" };
// Kimi Code model ids: the subscription aliases (kimi-code/…) and the bare platform-style names a user may
// paste (kimi-k3.1-pro). A prefix hints at the other provider only when the catalog does not list the id.
const KIMI_MODEL_PATTERN = /^(kimi-code\/|kimi-|k3)/i;
const CODEX_MODEL_PATTERN = /^(gpt-|codex-)/i;
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const SCOPES = ["uncommitted", "branch", "commit", "files"];
// The server entry in .mcp.json allows 600000 ms per call, and progress notifications reset that timer.
const DEFAULT_WAIT_MS = 600_000;
const MAX_WAIT_MS = 1_200_000;
// Without a progress token the host cannot be kept waiting, so the call returns a pending job early.
const UNNOTIFIED_WAIT_MS = 20_000;
const JOB_TIMEOUT_MS = envInteger("AGENT_BRIDGE_TIMEOUT_MS", 1_200_000);
const MAX_CONCURRENT = envInteger("AGENT_BRIDGE_MAX_CONCURRENT", 2);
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

// --- Plugin settings and the model catalogs ------------------------------------------------------

// Defaults per task kind come from the plugin settings in ZCode (Settings → Plugins → Agent Bridge).
// .mcp.json hands them over as AGENT_BRIDGE_<KIND>_PROVIDER, AGENT_BRIDGE_<KIND>_MODEL and
// AGENT_BRIDGE_<KIND>_EFFORT; empty means "leave it to the CLI". The titles are the ones the user sees in the
// plugin settings.
const SETTING_TITLES = {
  planProvider: "Провайдер для планирования",
  planModel: "Модель для планирования",
  planEffort: "Усилие для планирования",
  reviewProvider: "Провайдер для ревью",
  reviewModel: "Модель для ревью",
  reviewEffort: "Усилие для ревью",
  runProvider: "Провайдер для исполнения",
  runModel: "Модель для исполнения",
  runEffort: "Усилие для исполнения",
};

function envDefaults(kind) {
  const prefix = `AGENT_BRIDGE_${kind.toUpperCase()}_`;
  const setting = (suffix) => (process.env[prefix + suffix] ?? "").trim() || null;
  const provider = setting("PROVIDER");
  return { provider: provider && PROVIDERS.includes(provider) ? provider : null, model: setting("MODEL"), effort: setting("EFFORT") };
}

// Each kind keeps a choice per provider, so the panel shows both assignments at once. The plugin settings
// were Codex-shaped before the slots existed, so their model and effort feed the codex slot; the kimi slot
// has no plugin setting and falls straight to the Kimi config. Fields merge per field: a panel-saved model
// leaves the effort with the plugin setting. A saved null lets the CLI pick; the config is the last fallback.
function defaultsFor(kind) {
  const env = envDefaults(kind);
  const stored = storedChoices()[kind];
  const field = (saved, name, setting) =>
    saved && name in saved ? { value: saved[name], source: "panel" } : setting ? { value: setting, source: "settings" } : { value: null, source: null };
  const slot = (provider) => {
    const saved = stored?.[provider];
    const settings = provider === "codex" ? { model: env.model, effort: env.effort } : { model: null, effort: null };
    return {
      model: field(saved, "model", settings.model),
      effort: field(saved, "effort", settings.effort),
    };
  };
  return {
    provider: stored && "provider" in stored ? stored.provider : env.provider,
    codex: slot("codex"),
    kimi: slot("kimi"),
  };
}

// The choices saved from the session panel live in a file of their own, so that codex_defaults can change them
// without the ZCode settings screen. A saved field beats the plugin setting.
const BRIDGE_HOME = (process.env.AGENT_BRIDGE_HOME ?? "").trim() || path.join(os.homedir(), ".agent-bridge");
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
      if (typeof entry.provider === "string" && PROVIDERS.includes(entry.provider)) saved.provider = entry.provider;
      const slot = (raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const fields = {};
        if ("model" in raw && (raw.model === null || typeof raw.model === "string")) fields.model = raw.model;
        if ("effort" in raw && (raw.effort === null || typeof raw.effort === "string")) fields.effort = raw.effort;
        return Object.keys(fields).length ? fields : null;
      };
      saved.codex = slot(entry.codex);
      saved.kimi = slot(entry.kimi);
      const flat = slot({ model: entry.model, effort: entry.effort });
      if (flat) {
        // The old shape could inherit its provider from the plugin settings without storing it in the file.
        const provider = saved.provider ?? envDefaults(kind).provider ?? "codex";
        if (provider === "kimi") {
          if (flat.model !== undefined) saved.kimi ??= { model: flat.model };
        } else saved.codex ??= flat;
      }
      if (saved.provider || saved.codex || saved.kimi) clean[kind] = saved;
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

// One reading per provider, kept for CATALOG_TTL_MS: the Codex list comes from app-server, the Kimi list from
// its CLI. A failure is remembered as long as a success, so a CLI that is down cannot slow down every call.
const CATALOG_READERS = { codex: async () => modelCatalog(await resolveCodex()), kimi: kimiModelCatalog };
// What tells a kept reading from an outdated one before its time is up. The Kimi list is the model tables of
// the CLI's config, which its TUI rewrites while the bridge runs when the plan offers a model they lack: kept,
// such a list leaves the model out of the panel and has it refused.
const CATALOG_STAMPS = { codex: async () => null, kimi: kimiModelTables };
const catalogs = { codex: { at: 0, models: null, error: null }, kimi: { at: 0, models: null, error: null } };

/**
 * The model list a provider validates names against. Its models are null when the list could not be read,
 * and its error then says why. `fresh` reads again while the kept reading is still current.
 */
async function providerCatalog(provider, { fresh = false } = {}) {
  const kept = catalogs[provider];
  if (kept.pending) return kept.pending;
  if (!fresh && Date.now() - kept.at < CATALOG_TTL_MS && kept.stamp === (await CATALOG_STAMPS[provider]())) return catalogs[provider];
  kept.pending = (async () => {
    // Taken before the list: a config rewritten while the list is read differs from it at the next call.
    const stamp = await CATALOG_STAMPS[provider]();
    let models = null;
    let error = null;
    try {
      models = await CATALOG_READERS[provider]();
    } catch (failure) {
      error = failure.message;
    }
    if (fresh && models === null && kept.models) {
      // An older list is better than none, so a reading asked for by an id it lacks leaves it in place when it
      // fails, its own time still running. The settled promise is left out: it would pass for a reading in flight.
      const { pending, ...older } = kept;
      catalogs[provider] = older;
      return older;
    }
    const reading = { at: Date.now(), models, error, stamp };
    catalogs[provider] = reading;
    return reading;
  })();
  return kept.pending;
}

/**
 * The reading a call that names a model checks it against: the kept one while its list knows the id, else one
 * read again. A list can be behind a CLI for a reason its stamp does not see, and a refusal is where that does
 * harm. A fresh reading that succeeds replaces the kept one, so the status and the panel follow it.
 */
async function catalogKnowing(provider, model) {
  const kept = await providerCatalog(provider);
  if (!model || !kept.models || kept.models.some((entry) => entry.id === model)) return kept;
  return providerCatalog(provider, { fresh: true });
}

/** The readings of both providers, for the calls that report every slot. */
async function bothCatalogs() {
  const [codex, kimi] = await Promise.all([providerCatalog("codex"), providerCatalog("kimi")]);
  return { codex, kimi };
}

// How the refusal of an unavailable model ends: with the list to choose from, or with why the list is empty.
const chooseFrom = (provider, selectable) => {
  const ids = selectable.map((entry) => entry.id).join(", ");
  return ids ? ` Choose one of: ${ids}.` : ` The ${PROVIDER_LABELS[provider]} CLI lists no model; codex_status says why.`;
};

// How the refusal of an unsupported effort ends: with the model's efforts, or with the fact that it declares none.
const effortsOf = (entry) =>
  entry.efforts.length ? ` Its efforts: ${entry.efforts.join(", ")}.` : " Its CLI declares no efforts for it, so none can be passed.";

/**
 * The provider, model and effort a job runs with: the call's arguments, else the provider's own slot of the
 * kind (panel choice, then the plugin settings for codex), else the CLI's own choice. A model that belongs
 * to the other provider is refused with a hint, and so is an effort the model does not support: neither CLI
 * checks one it is given, and a mistyped Kimi alias would silently fall back to another model. For Kimi the
 * effort travels in `environment`, the child's environment of the one run, instead of on the command line.
 */
async function settleChoice(kind, args, threadId) {
  const defaults = defaultsFor(kind);
  const askedProvider = choice(args, "provider", PROVIDERS);
  const askedModel = text(args, "model");
  const askedEffort = choice(args, "effort", EFFORTS);
  const provider = askedProvider ?? defaults.provider ?? "codex";
  const slot = defaults[provider];
  // A foreign default model is dropped below, so the model stays mutable.
  let model = askedModel ?? slot.model.value;
  const effort = askedEffort ?? slot.effort.value;
  const environment = provider === "kimi" ? kimiEnvironment(effort) : undefined;
  // Names the place the user has to fix when a value turns out to be unusable.
  const blamed = (field, asked) => {
    if (asked !== undefined) return `Argument "${field}"`;
    if (defaults[provider][field.toLowerCase()]?.source === "panel") {
      return `The choice in the Agent Bridge panel for ${PROVIDER_LABELS[provider]} ${KIND_LABELS[kind]}`;
    }
    return `The plugin setting "${SETTING_TITLES[kind + field]}"`;
  };
  if (!model && !effort) return { provider, model, effort, notes: [], environment };

  if (effort && !EFFORTS.includes(effort)) {
    throw new ToolError(
      `${blamed("Effort", askedEffort)} has the effort "${effort}", which is not known. Choose one of: ${EFFORTS.join(", ")}.`,
    );
  }
  const notes = [];
  // A Kimi follow-up that names no model resumes on the model of its session, which the bridge cannot read:
  // its effort goes unchecked, and no catalog is needed for that.
  if (provider === "kimi" && threadId && !model && effort) {
    notes.push(
      `The effort "${effort}" is passed to Kimi unchecked: ` +
        "the follow-up runs on the model of its session, which the bridge cannot read.",
    );
    return { provider, model, effort, notes, environment };
  }
  const { models } = await catalogKnowing(provider, model);
  // A slot holds its own provider's models. Without a list, a foreign-looking saved id (a hand-edited file,
  // mostly) is dropped with a note; with one, an id the list does not know is refused whatever it looks like.
  // An explicitly named foreign model stays a refusal either way — that is the caller's mistake.
  if (model && !models?.some((entry) => entry.id === model)) {
    if (!askedModel && !models && provider === "codex" && KIMI_MODEL_PATTERN.test(model)) {
      notes.push(`The saved model "${model}" belongs to Kimi and is ignored for Codex; Codex picks its own.`);
      model = null;
    } else if (!askedModel && !models && provider === "kimi" && CODEX_MODEL_PATTERN.test(model)) {
      notes.push(`The saved model "${model}" belongs to Codex and is ignored for Kimi; Kimi picks its own.`);
      model = null;
    } else if (askedModel && provider === "codex" && KIMI_MODEL_PATTERN.test(model)) {
      throw new ToolError(
        `${blamed("Model", askedModel)} names "${model}", which is a Kimi Code model. ` +
          `Pass provider "kimi", or call kimi_plan, kimi_review or kimi_run.`,
      );
    } else if (askedModel && provider === "kimi" && CODEX_MODEL_PATTERN.test(model)) {
      throw new ToolError(
        `${blamed("Model", askedModel)} names "${model}", which is a Codex model. ` +
          `Pass provider "codex", or call codex_plan, codex_review or codex_run.`,
      );
    }
  }
  if (models) {
    const selectable = models.filter((entry) => !entry.hidden);
    if (model && !selectable.some((entry) => entry.id === model)) {
      throw new ToolError(
        `${blamed("Model", askedModel)} has the model "${model}", which is not available to ${PROVIDER_LABELS[provider]}.` +
          chooseFrom(provider, selectable),
      );
    }
    const configured = provider === "kimi" ? await kimiDefaults() : await codexDefaults();
    // The Codex catalog names the CLI's default model. For Kimi the catalog's mark is the bridge's own copy of
    // an earlier config read, so there the config alone can name the model a job falls back to.
    const chosen = model ?? configured.model ?? (provider === "codex" ? models.find((entry) => entry.isDefault)?.id : null);
    const entry = selectable.find((item) => item.id === chosen);
    if (effort && entry && !entry.efforts.includes(effort)) {
      throw new ToolError(
        `${blamed("Effort", askedEffort)} has the effort "${effort}", which model ${chosen} does not support.${effortsOf(entry)}`,
      );
    }
  }
  return { provider, model, effort, notes, environment };
}

// What every slot of every kind runs with when a call names nothing: null means the CLI decides by itself.
// Six flat entries, one per kind and provider, plus the routing provider each kind would use. Each provider's
// reading of its model list is what its saved values are checked against.
async function defaultChoices(readings) {
  const configured = { codex: await codexDefaults(), kimi: await kimiDefaults() };
  const choices = [];
  const routing = {};
  for (const kind of KINDS) {
    const defaults = defaultsFor(kind);
    routing[kind] = defaults.provider ?? "codex";
    for (const provider of PROVIDERS) {
      const slot = defaults[provider];
      const configOf = configured[provider];
      const catalogOf = readings[provider];
      const configName = provider === "kimi" ? "Kimi config" : "Codex config";
      // A panel choice is authoritative even when it is null: the null pins "let the CLI pick". An empty
      // plugin setting still falls through to the CLI config.
      const resolve = (field, configValue) => {
        if (slot[field].source === "panel") return { value: slot[field].value, source: "bridge panel" };
        if (slot[field].value !== null) return { value: slot[field].value, source: "plugin settings" };
        return { value: configValue ?? null, source: configValue != null ? configName : null };
      };
      const model = resolve("model", configOf.model);
      const effort = resolve("effort", configOf.effort);
      // The model a job of this slot runs with when the choice leaves it to the CLI: the one its config names,
      // else the default the Codex catalog marks. An effort is checked against it, as settleChoice checks it.
      const cliModel = configOf.model ?? (provider === "codex" ? catalogOf.models?.find((item) => item.isDefault)?.id : null);
      const effectiveModel = model.value ?? cliModel ?? null;
      const entry = catalogOf.models?.find((item) => item.id === effectiveModel && !item.hidden) ?? null;
      const warnings = [];
      if (model.value && catalogOf.models && !entry) {
        warnings.push(`this model is not available to ${PROVIDER_LABELS[provider]}`);
      }
      // An effort the bridge was given is checked against the model for both providers. The one the Kimi config
      // names reaches no run, so it is left to the CLI, which knows its models.
      if (effort.value && (provider === "codex" || effort.source !== configName) && entry && !entry.efforts.includes(effort.value)) {
        warnings.push(`model ${effectiveModel} does not support this effort`);
      }
      choices.push({
        kind,
        provider,
        model: model.value,
        effort: effort.value,
        modelSource: model.source,
        effortSource: effort.source,
        // Null only when no catalog is there to name the CLI's default.
        effectiveModel,
        warnings,
      });
    }
  }
  return { choices, routing, kimiDefaultModel: configured.kimi.model };
}

// The same choices as the lines codex_status prints, with unusable settings pointed out. The routing line
// of each kind comes first, then the two slots — Codex and Kimi — with their own model and effort.
function describeDefaults(choices, routing) {
  const label = (kind) => ({ plan: "Planning", review: "Review", run: "Execution" }[kind]);
  const lines = KINDS.map((kind) => `${label(kind)}: ${PROVIDER_LABELS[routing[kind]]} runs by default`);
  for (const choice of choices) {
    lines.push(
      `${label(choice.kind)} (${PROVIDER_LABELS[choice.provider]}): model ${choice.model ?? "the CLI default"}` +
        `${choice.modelSource ? ` (${choice.modelSource})` : ""}, ` +
        `effort ${choice.effort ?? "the model default"}` +
        `${choice.effort && choice.effortSource ? ` (${choice.effortSource})` : ""}` +
        `${choice.warnings.length ? `. Warning: ${choice.warnings.join("; ")}.` : ""}`,
    );
  }
  return lines;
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

/** The Kimi Code part of the usage text: the plan windows and the wallet, or why they are not available. */
function kimiUsageLines(kimi) {
  if (!kimi.available) return [`Kimi usage: ${kimi.error}`];
  const names = { fiveHour: "5-hour window", weekly: "Weekly window", monthTotal: "Month (total)", monthCode: "Month (coding)" };
  const lines = ["Kimi Code plan:"];
  for (const window of kimi.windows) {
    const reset = window.resetsAt ? `, resets ${until(window.resetsAt / 1000)}` : "";
    lines.push(`${names[window.id] ?? window.id}: ${window.usedPercent}% used${reset}.`);
  }
  if (kimi.extraUsage) {
    lines.push(`Extra usage left: ${number(kimi.extraUsage.amountLeft / 100)}${kimi.extraUsage.currency ? ` ${kimi.extraUsage.currency}` : ""}.`);
  }
  return lines;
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
  (process.env.AGENT_BRIDGE_WORKTREE_ROOT ?? "").trim() ||
  path.join(os.homedir(), ".agent-bridge", "worktrees");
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
function createWorktree(repo, slug, key, provider) {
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
  const branch = `${provider}/${slug}-${key}`;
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
  const subject = job.spec.objective.split(/\r?\n/)[0].trim().slice(0, 72) || `${PROVIDER_LABELS[job.provider]} task`;
  const marker = job.provider === "kimi" ? "Session" : "Thread";
  return `${subject}\n\nDelegated to ${PROVIDER_LABELS[job.provider]} (${job.model ?? "the default model"}) through agent-bridge.\n${marker}: ${job.threadId ?? "unknown"}`;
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
  const tool = job.provider === "kimi" ? "kimi_review" : "codex_review";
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
      ? `review with ${tool} (cwd = the worktree, scope "branch", base "${base}"); `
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
    provider: spec.provider ?? "codex",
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
    notes: spec.notes ?? [],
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
  const launch = await (job.provider === "kimi" ? resolveKimi() : resolveCodex());
  // Scratch files stay outside the project so that a review never sees them as part of the change.
  const scratch = await mkdtemp(path.join(os.tmpdir(), "agent-bridge-"));
  job.scratch = scratch;
  let status;
  try {
    // An execution job first gets the directory it works in: a new worktree, or the directory of its thread.
    if (job.spec.prepare) await job.spec.prepare(job);
    // Read before Codex starts, so that the report can show what the job consumed. Reading costs no quota.
    // Kimi has no headless usage report, so its jobs skip the reading entirely.
    job.usageBefore = job.provider === "codex" ? await planUsage({ maxAgeMs: USAGE_REUSE_MS }) : null;
    job.ran = true;
    status = await perform(job, launch, path.join(scratch, "last-message.md"), scratch);
    job.usageAfter = job.provider === "codex" ? await planUsage() : null;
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

async function perform(job, launch, outputFile, scratch) {
  const agent = PROVIDER_LABELS[job.provider];
  // Codex reads its prompt from stdin; Kimi takes one argv value, so its prompt goes into a scratch file
  // and the command line only names the file.
  let argv;
  let input = job.spec.input;
  if (job.provider === "kimi") {
    const taskFile = path.join(scratch, "task.md");
    writeFileSync(taskFile, input, "utf8");
    argv = job.spec.arguments(taskFile);
    input = "";
  } else {
    argv = job.spec.arguments(outputFile);
  }
  const run = runCodex(launch, {
    cwd: job.spec.cwd,
    argv,
    input,
    timeoutMs: job.timeoutMs,
    // The environment of one run when it has one of its own: Kimi's carries the effort the bridge chose.
    env: job.spec.environment,
    onEvent: job.provider === "codex" ? (event) => observe(job, event) : undefined,
    onLine: job.provider === "kimi" ? (event) => observeKimi(job, event) : undefined,
  });
  job.stop = run.cancel;
  if (job.cancelWanted) run.cancel();
  const outcome = await run;
  job.stderr = outcome.stderr;
  if (job.provider === "codex" && WINDOWS_SANDBOX_FAILURE.test(outcome.stderr)) job.sandboxBlocked = true;
  if (outcome.cancelRequested) return "cancelled";
  if (outcome.timedOut) {
    job.error = `${agent} did not finish within ${Math.round(job.timeoutMs / 1000)} s and was stopped.`;
    return "timeout";
  }
  if (outcome.spawnError) {
    job.error = `${agent} could not be started: ${outcome.spawnError}`;
    return "failed";
  }
  if (outcome.exitCode !== 0) {
    const exit = `${agent} exited with code ${outcome.exitCode}.`;
    if (job.provider === "kimi") {
      job.error = exit + (outcome.stderr ? `\n\n${outcome.stderr}` : "");
      // The result adds stderr separately when it has not already been folded into the error.
      job.stderr = "";
    } else {
      job.error ||= exit;
    }
    return "failed";
  }
  job.message = (job.provider === "codex" ? await readLastMessage(outputFile) : null) ?? job.message;
  if (!job.message) {
    job.error ||= `${agent} finished without a final message.`;
    return "failed";
  }
  return "completed";
}

// Kimi streams `role`-shaped lines rather than Codex's `type`-shaped events: the session id arrives in a
// trailing meta line, commands are tool calls followed by their results, and the final message is the last
// assistant line with text.
function observeKimi(job, event) {
  if (event.role === "meta" && event.type === "session.resume_hint" && typeof event.session_id === "string" && event.session_id) {
    job.threadId = event.session_id;
    if (job.kind === "run") threadDirectories.set(job.threadId, job.spec.cwd);
  }
  if (event.role === "meta" && event.type === "turn.step.retrying") {
    job.activity = `retrying after ${event.error_name ?? "an error"}: ${event.error_message ?? "unknown"}`;
  }
  if (event.role === "assistant" && Array.isArray(event.tool_calls)) {
    for (const call of event.tool_calls) {
      let command = call?.function?.name ?? "a tool";
      try {
        const parsed = JSON.parse(call?.function?.arguments ?? "{}");
        if (typeof parsed?.command === "string") command = parsed.command;
      } catch {
        // The name stands in when the arguments are not a command object.
      }
      job.activity = commandSummary(command);
    }
  }
  if (event.role === "tool") job.commands += 1;
  if (event.role === "assistant" && typeof event.content === "string" && event.content) {
    job.message = event.content;
  }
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
      message: `${PROVIDER_LABELS[job.provider]} ${job.kind} is ${liveState(job)}`,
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
    process.stderr.write(`[agent-bridge] the worktree of ${job.id} stayed behind: ${error.message}\n`);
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
    provider: job.provider,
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
    notes: job.notes?.length ? job.notes : null,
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
  const agent = PROVIDER_LABELS[job.provider];
  const marker = job.provider === "kimi" ? "session" : "thread";
  const identity = `job ${job.id}${job.threadId ? `, ${marker} ${job.threadId}` : ""}`;
  const worktree = job.place ? ` Worktree: ${job.place.worktree}.` : "";
  const data = { job: jobView(job, { result: true }) };
  if (job.status === "queued" || job.status === "running") {
    return textResult(
      `${agent} ${job.kind} is ${liveState(job)} (${identity}).${worktree} Call codex_job with this job_id to wait for the result.`,
      false,
      data,
    );
  }
  const running = job.status === "completed" ? "finished" : job.status;
  const meta = [
    `${agent} ${job.kind} ${running} in ${elapsedSeconds(job)} s`,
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
  let hint = "";
  if (job.status === "completed" && job.threadId && (job.kind === "plan" || job.kind === "run")) {
    const target = job.provider === "kimi"
      ? `thread_id (Kimi's session id) to kimi_${job.kind}`
      : `thread_id to codex_${job.kind} with provider "codex"`;
    const purpose = job.kind === "plan" ? "refine the plan in the same conversation" : "continue in the same directory";
    hint = `\n\nPass this ${target} to ${purpose}.`;
  }
  const changes = job.changes ? `\n\nChanges:\n${describeChanges(job)}` : "";
  const sandbox = job.sandboxBlocked ? `\n\n${sandboxNote(job)}` : "";
  const notes = job.notes?.length ? `\n\nNote: ${job.notes.join(" ")}` : "";
  // Quota is reported once Codex has actually been started; a job refused before that consumed nothing.
  // Kimi has no headless usage report, so its jobs carry no plan-usage line at all.
  const usage = job.ran && job.provider === "codex" ? `\n\n${usageSummary(job.usageBefore, job.usageAfter)}` : "";
  return textResult(
    `${meta}.${body ? `\n\n${body}` : ""}${changes}${hint}${sandbox}${notes}${usage}`,
    job.status !== "completed",
    data,
  );
}

function listJobs() {
  const entries = [...jobs.values()].reverse();
  const data = { jobs: entries.map((job) => jobView(job)) };
  if (!entries.length) return textResult("No bridge jobs in this session yet.", false, data);
  const lines = entries.map((job) => {
    const state = job.finishedAt ? `${job.status}, ${elapsedSeconds(job)} s` : liveState(job);
    const where = job.place ? ` on ${job.place.branch}` : "";
    const choice = job.model ? ` [${job.model}]` : "";
    return `- ${job.id}: ${PROVIDER_LABELS[job.provider]} ${job.kind}${choice}${where} ${state} — ${job.spec.title}`;
  });
  return textResult(`Bridge jobs, newest first:\n${lines.join("\n")}`, false, data);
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
  description: "Absolute path of the project directory the agent works in. It can read the directory but not change it outside the task rules.",
};
const providerSchema = {
  type: "string",
  enum: PROVIDERS,
  description:
    "Which CLI runs this call: Codex (default) or Kimi Code. A Kimi model id implies kimi; the kimi_plan, kimi_review " +
    "and kimi_run tools are the same calls pinned to Kimi, handy to run both CLIs in parallel.",
};
const effortSchema = {
  type: "string",
  enum: EFFORTS,
  description:
    "Reasoning effort for this call. It has to be one of the efforts the chosen model supports (codex_status lists them). " +
    "Omit it to use the effort saved in the provider's panel slot, then the plugin setting (Codex only), then the CLI config.",
};
const modelSchema = {
  type: "string",
  description:
    "Model for this call, given by its id — a Codex id such as gpt-6.3-astra or a Kimi alias such as kimi-code/kimi-for-coding. " +
    "Omit it to use the plugin setting, or else the model from the CLI config. codex_status lists the available models with their efforts.",
};
const waitSchema = {
  type: "integer",
  minimum: 0,
  description: `Milliseconds to wait before the call returns with status "pending" and a job_id. Default ${DEFAULT_WAIT_MS}.`,
};

async function finishCall(job, args, context) {
  const requested = milliseconds(args, "wait_ms", DEFAULT_WAIT_MS, MAX_WAIT_MS);
  const waitMs = context.progressToken === undefined ? Math.min(requested, UNNOTIFIED_WAIT_MS) : requested;
  await waitFor(job, waitMs, context);
  return format(job);
}

// --- The three task kinds, shared by the codex_* and kimi_* tools --------------------------------

async function startPlan(args, context) {
  const cwd = await directory(args);
  const objective = text(args, "objective", { required: true });
  const threadId = text(args, "thread_id");
  const { provider, model, effort, notes, environment } = await settleChoice("plan", args, threadId);
  const job = startJob({
    kind: "plan",
    provider,
    model,
    notes,
    environment,
    title: threadId ? `follow-up: ${objective}` : objective,
    cwd,
    input: planPrompt({
      objective,
      context: text(args, "context"),
      paths: threadId ? undefined : list(args, "paths"),
      followUp: Boolean(threadId),
      provider,
    }),
    arguments:
      provider === "kimi"
        ? kimiArguments({ threadId, model })
        : planArguments({ cwd, threadId, effort, model }),
  });
  return finishCall(job, args, context);
}

async function startReview(args, context) {
  const cwd = await directory(args);
  const scope = choice(args, "scope", SCOPES, { required: true });
  const { provider, model, effort, notes, environment } = await settleChoice("review", args);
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
    input = filesReviewPrompt({ ...review, paths, provider });
    arguments_ =
      provider === "kimi"
        ? kimiArguments({ model })
        : (file) => [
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
    const scopeDescription = describeScope(scope, base, commit);
    if (provider === "kimi") {
      // Kimi has no built-in review mode: every scope goes through the prompt, and the reviewer reads the diff itself.
      input = guidedReviewPrompt({ scope: scopeDescription, ...review, provider });
      arguments_ = kimiArguments({ model });
    } else {
      input = guided ? reviewInstructions({ ...review, scope: scopeDescription }) : "";
      arguments_ = reviewArguments({ range: guided ? [] : reviewRange(scope, base, commit), effort, model });
    }
    title = scope === "branch" ? `branch against ${base}` : scope === "commit" ? `commit ${commit}` : scope;
  }
  const job = startJob({ kind: "review", provider, model, notes, environment, title, cwd, input, arguments: arguments_ });
  return finishCall(job, args, context);
}

async function startRun(args, context) {
  const cwd = await directory(args);
  const objective = text(args, "objective", { required: true });
  const threadId = text(args, "thread_id");
  const { provider, model, effort, notes, environment } = await settleChoice("run", args, threadId);
  const allowNetwork = boolean(args, "allow_network") ?? false;
  const askedCommit = boolean(args, "commit");
  const where = choice(args, "where", ["worktree", "in-place"]);
  const inPlace = where === "in-place";
  // Where the agent works is settled when the job starts: a new worktree, the project directory, or the directory of the thread.
  const prepare = async (job) => {
    if (threadId) {
      const known =
        threadDirectories.get(threadId) ??
        (job.provider === "kimi"
          ? await kimiSessionDirectory(await resolveKimi(), threadId)
          : await threadDirectory(await resolveCodex(), threadId).catch(() => null));
      if (known) job.spec.cwd = known;
      if (isBridgeWorktree(job.spec.cwd)) job.place = worktreeInfo(job.spec.cwd);
      job.spec.commit = askedCommit ?? Boolean(job.place);
      job.spec.arguments =
        job.provider === "kimi"
          ? kimiArguments({ threadId, model })
          : runArguments({ cwd: job.spec.cwd, threadId, effort, model, allowNetwork });
      return;
    }
    if (inPlace) {
      job.spec.commit = askedCommit ?? false;
      job.spec.arguments =
        job.provider === "kimi"
          ? kimiArguments({ model })
          : runArguments({ cwd, effort, model, allowNetwork });
      return;
    }
    const slug = slugOf(objective);
    job.place = createWorktree(cwd, slug, job.id.slice(-8), job.provider);
    job.spec.commit = askedCommit ?? true;
    job.spec.cwd = job.place.worktree;
    job.spec.arguments =
      job.provider === "kimi"
        ? kimiArguments({ model })
        : runArguments({ cwd: job.spec.cwd, effort, model, allowNetwork });
  };
  const title = threadId
    ? `follow-up: ${objective}`
    : inPlace
      ? `in-place: ${objective}`
      : objective;
  const job = startJob({
    kind: "run",
    provider,
    model,
    notes,
    environment,
    objective,
    title,
    cwd,
    timeoutMs: Math.max(60_000, milliseconds(args, "timeout_ms", JOB_TIMEOUT_MS, MAX_RUN_MS)),
    input: runPrompt({
      objective,
      context: text(args, "context"),
      paths: threadId ? undefined : list(args, "paths"),
      followUp: Boolean(threadId),
      provider,
      allowNetwork,
    }),
    prepare,
  });
  return finishCall(job, args, context);
}

const TOOLS = [
  {
    name: "codex_status",
    description:
      "Check the bridge without spending model quota: whether the Codex CLI and the Kimi Code CLI are found and logged in, " +
      "which provider, model and effort planning, review and execution use by default (plugin settings, else the CLI config), " +
      "and which models can be chosen. Call this before the first delegation in a session, to pick a model, or when a call fails.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Check the CLIs and list models", readOnlyHint: true },
    async run() {
      const status = await codexStatus();
      // The Kimi status and the Kimi model list each start the CLI once, so they are read side by side.
      const [kimi, readings] = await Promise.all([kimiStatus(), bothCatalogs()]);
      const { models, error } = readings.codex;
      const kimiReading = readings.kimi;
      const { choices, routing, kimiDefaultModel } = await defaultChoices(readings);
      const lines = [];
      if (status.found) {
        lines.push(
          `Codex CLI ${status.version ?? "(version unknown)"} found via ${status.source}.`,
          status.loggedIn
            ? `Logged in: ${status.login}`
            : "Not logged in. Run `codex login` in a terminal, then call this again.",
        );
      } else {
        lines.push(`Codex CLI: ${status.message}`);
      }
      if (kimi.error) {
        lines.push(`Kimi Code CLI ${kimi.version ?? "(no version)"} found via ${kimi.source}, but it does not run: ${kimi.error}`);
      } else if (kimi.found) {
        lines.push(
          `Kimi Code CLI ${kimi.version ?? "(version unknown)"} found via ${kimi.source}.`,
          kimi.loggedIn
            ? "Logged in: a Kimi Code login is stored; the CLI renews its access token."
            : "Not logged in. Run `kimi login` in a terminal, then call this again.",
          "Kimi runs without the Codex OS sandbox: for planning and review, read-only holds as an instruction in the prompt.",
          "An effort named in a call or saved in the panel reaches Kimi for that job; without one, Kimi takes the effort from the [thinking] section of ~/.kimi-code/config.toml.",
        );
      } else {
        lines.push(`Kimi Code CLI: ${kimi.message}`);
      }
      lines.push(
        "",
        "Defaults, changeable in the session panel or in the plugin settings (Settings → Plugins → Agent Bridge):",
        ...describeDefaults(choices, routing),
        "",
      );
      if (models) {
        lines.push('Models of Codex for the "model" argument, with their efforts:');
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
          `The Codex model list is unavailable right now (${error}), so a "model" argument is passed to Codex unchecked.`,
        );
      }
      // The alias is what a call names; the name after it is what the Kimi CLI shows in its picker.
      lines.push("", 'Models of Kimi Code for the "model" argument, as its CLI lists them:');
      if (kimiReading.models?.length) {
        for (const entry of kimiReading.models) {
          const efforts = entry.efforts.length ? ` Efforts: ${entry.efforts.join(", ")}.` : "";
          const mark = entry.id === kimiDefaultModel ? " (Kimi default)" : "";
          lines.push(`- ${entry.id} — ${entry.displayName}${mark}. ${entry.description}${efforts}`);
        }
      } else if (kimiReading.models) {
        lines.push("The Kimi CLI lists no model; run `kimi login`, then call this again.");
      } else if (kimi.found) {
        lines.push(
          `The Kimi model list is unavailable right now (${kimiReading.error}), so a "model" argument is passed to Kimi unchecked.`,
        );
      }
      const codexModels = models
        ? models
            .filter((entry) => !entry.hidden)
            .map((entry) => ({
              id: entry.id,
              description: entry.description.trim(),
              isDefault: entry.isDefault,
              efforts: entry.efforts,
            }))
        : null;
      return textResult(lines.join("\n"), status.found ? !status.loggedIn : !kimi.found, {
        found: status.found,
        message: status.found ? null : status.message,
        loggedIn: status.loggedIn,
        version: status.version ?? null,
        source: status.source ?? null,
        login: status.login || null,
        providers: {
          codex: {
            found: status.found,
            loggedIn: status.loggedIn,
            version: status.version ?? null,
            source: status.source ?? null,
            login: status.login || null,
            models: codexModels,
            catalogError: error ?? null,
          },
          kimi: {
            found: kimi.found,
            loggedIn: kimi.loggedIn,
            version: kimi.version ?? null,
            source: kimi.source ?? null,
            login: kimi.found ? kimi.login : null,
            error: kimi.error ?? null,
            models: kimiReading.models?.map((entry) => ({
              id: entry.id,
              displayName: entry.displayName,
              description: entry.description,
              isDefault: entry.id === kimiDefaultModel,
              efforts: entry.efforts,
            })) ?? null,
            catalogError: kimiReading.error ?? null,
          },
        },
        defaults: choices,
        routing,
        // The Codex models stay on the top level for the panel and the callers of the old shape.
        models: codexModels,
        catalogError: error ?? null,
      });
    },
  },
  {
    name: "codex_usage",
    description:
      "Show the plan usage of both providers without spending quota: the ChatGPT windows of Codex (5-hour and weekly, " +
      "reset times, rate-limit reset credits, token statistics) and the Kimi Code windows (5-hour, weekly, monthly, plus " +
      "the extra-usage wallet) from the Kimi API; a stored Kimi login whose fifteen-minute token has expired is " +
      "renewed through kimi login, which spends no model quota. Call it to judge whether a costly plan or review " +
      "fits, or to explain a usage-limit failure.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Show plan usage of both providers", readOnlyHint: true },
    async run() {
      // The same reading for machines: the session panel draws it.
      const data = { available: false, error: null, plan: null, tokens: null, tokenError: null, kimi: { available: false, error: null, windows: [], extraUsage: null } };
      let launch;
      try {
        launch = await resolveCodex();
      } catch (error) {
        // The Kimi reading needs no Codex: a machine with Kimi alone still gets its quota.
        const kimi = await kimiUsage();
        data.kimi = kimi;
        data.error = error.message;
        return textResult([`Usage windows are not available: ${error.message}`, "", ...kimiUsageLines(kimi)].join("\n"), !kimi.available, data);
      }
      const [account, kimi] = await Promise.all([accountUsage(launch), kimiUsage()]);
      const { limits, tokens } = account;
      data.kimi = kimi;
      if (limits.error) {
        data.error = limits.error;
        return textResult([`Usage windows are not available: ${limits.error}`, "", ...kimiUsageLines(kimi)].join("\n"), true, data);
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
      lines.push("", ...kimiUsageLines(kimi));
      return textResult(lines.join("\n"), !snapshot && !kimi.available, data);
    },
  },
  {
    name: "codex_defaults",
    description:
      "Show or change what planning, review and execution run with. Each kind keeps a slot per provider — codex and " +
      "kimi — with its own model and effort, plus one routing provider that a kind uses when the call names none. " +
      "Without arguments everything is reported; with kind, the kind. Save a slot with kind + provider and a model " +
      "and/or effort (checked against that provider's list; null lets the CLI pick); set the routing with " +
      "default_provider. A legacy call with kind and provider alone also sets routing; provider: null clears it. " +
      "reset: true with provider drops that slot, without it the whole kind. The session panel " +
      "saves its dropdowns here, and a saved choice survives sessions and beats the plugin settings.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: KINDS, description: "Which task kind: plan, review or run." },
        provider: {
          type: ["string", "null"],
          enum: [...PROVIDERS, null],
          description: 'Slot for model, effort or a slot reset. Used alone with kind, it sets routing or clears it with null.',
        },
        model: { type: ["string", "null"], description: "Model id to save for this slot, or null to let the CLI pick." },
        effort: {
          type: ["string", "null"],
          enum: [...EFFORTS, null],
          description:
            "Reasoning effort to save for this slot and pass to its provider (Codex or Kimi). " +
            "Use one of the model's supported efforts, or null to let the model pick.",
        },
        default_provider: {
          type: "string",
          enum: PROVIDERS,
          description: 'The provider this kind runs with when the call names none: "codex" or "kimi".',
        },
        reset: { type: "boolean", description: "Drop a saved choice: with provider, that provider's slot; without, the whole kind." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Set default providers and models" },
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
      "Ask the CLI (Codex, or Kimi with provider \"kimi\") to explore the project read-only and return an implementation plan, " +
      "or to refine an earlier plan when thread_id is given. The agent reads the repository itself but does not see this " +
      "conversation, so put every constraint into context. " +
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
            "What the agent cannot learn from the code: constraints, decisions already made, project rules, work already done.",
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
        provider: providerSchema,
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate planning to Codex" },
    async run(args, context) {
      return startPlan(args, context);
    },
  },
  {
    name: "kimi_plan",
    description:
      "Ask Kimi (Moonshot) to explore the project read-only and return an implementation plan, or to refine an earlier plan " +
      "when thread_id is given — the same as codex_plan with provider \"kimi\", handy to run Kimi in parallel with Codex. " +
      "Kimi reads the repository itself but does not see this conversation, so put every constraint into context. " +
      "Read-only is by instruction only: Kimi runs without the Codex OS sandbox. " +
      "Slow: from about a minute to several minutes. Returns the plan and a session id for follow-ups.",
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
            "What Kimi cannot learn from the code: constraints, decisions already made, project rules, work already done.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Files or directories to start from, relative to cwd.",
        },
        cwd: cwdSchema,
        thread_id: {
          type: "string",
          description: "session id of an earlier kimi_plan result, to continue that planning conversation.",
        },
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate planning to Kimi" },
    async run(args, context) {
      return startPlan({ ...args, provider: "kimi" }, context);
    },
  },
  {
    name: "codex_review",
    description:
      "Ask the CLI (Codex, or Kimi with provider \"kimi\") to review code read-only and to report only findings it confirmed " +
      "in the code, most severe first (labelled [P0] to [P3]). Git scopes use Codex's built-in review; " +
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
        provider: providerSchema,
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["cwd", "scope"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate code review to Codex" },
    async run(args, context) {
      return startReview(args, context);
    },
  },
  {
    name: "kimi_review",
    description:
      "Ask Kimi (Moonshot) to review code read-only and to report only findings it confirmed in the code, most severe first " +
      "(labelled [P0] to [P3]) — the same as codex_review with provider \"kimi\", handy to run a second review in parallel. " +
      "The scope is named in the prompt and Kimi reads the diff itself. " +
      "Read-only is by instruction only: Kimi runs without the Codex OS sandbox. " +
      "Slow: from about half a minute to several minutes.",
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
    annotations: { title: "Delegate code review to Kimi" },
    async run(args, context) {
      return startReview({ ...args, provider: "kimi" }, context);
    },
  },
  {
    name: "codex_run",
    description:
      "Ask the CLI (Codex, or Kimi with provider \"kimi\") to carry out a task and change files. This is a bridge tool that writes. " +
      "By default the work happens in a new git worktree on its own branch (codex/… or kimi/…), created from the committed HEAD, " +
      "and after a successful run the bridge commits the result there: the working tree of the project is not touched, " +
      'and its uncommitted changes are not visible to the agent. where "in-place" lets it edit the project directory ' +
      "itself, so use it only when the user asked for that. A follow-up (thread_id) continues in the directory of its " +
      "thread. Slow: minutes. Returns what was done, the commit or the changed files, how to review and merge, and the plan usage.",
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
            "What the agent cannot learn from the code: constraints, decisions already made, project rules, the definition of done.",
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
          description: "Let the agent reach the network, for example to install dependencies. Default false.",
        },
        commit: {
          type: "boolean",
          description: "Commit the result after a successful run. Default true in a bridge worktree, false in-place.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 60_000,
          description: `Stop the agent after this many milliseconds. Default ${JOB_TIMEOUT_MS}.`,
        },
        provider: providerSchema,
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate execution to Codex", readOnlyHint: false },
    async run(args, context) {
      return startRun(args, context);
    },
  },
  {
    name: "kimi_run",
    description:
      "Ask Kimi (Moonshot) to carry out a task and change files — the same as codex_run with provider \"kimi\", handy to run " +
      "Kimi in parallel with Codex. By default the work happens in a new git worktree on its own branch (kimi/…), created " +
      "from the committed HEAD, and after a successful run the bridge commits the result there. " +
      'where "in-place" lets Kimi edit the project directory itself, so use it only when the user asked for that. ' +
      "Kimi runs without the Codex OS sandbox; the task rules hold as instructions. " +
      "A follow-up (thread_id) continues its session in the same directory. Slow: minutes.",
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
            "What Kimi cannot learn from the code: constraints, decisions already made, project rules, the definition of done.",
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
          description: "session id of an earlier kimi_run result, to continue that execution where it happened.",
        },
        allow_network: {
          type: "boolean",
          description: "Allow network access, for example to install dependencies. For Kimi this controls a prompt instruction rather than a sandbox setting. Default false.",
        },
        commit: {
          type: "boolean",
          description: "Commit the result after a successful run. Default true in a bridge worktree, false in-place.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 60_000,
          description: `Stop Kimi after this many milliseconds. Default ${JOB_TIMEOUT_MS}.`,
        },
        model: modelSchema,
        effort: effortSchema,
        wait_ms: waitSchema,
      },
      required: ["objective", "cwd"],
      additionalProperties: false,
    },
    annotations: { title: "Delegate execution to Kimi", readOnlyHint: false },
    async run(args, context) {
      return startRun({ ...args, provider: "kimi" }, context);
    },
  },
  {
    name: "codex_job",
    description:
      'Wait for an Agent bridge job that returned with status "pending" or "running", list the jobs of this session (omit job_id), ' +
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
  const askedProvider = args.provider === null ? null : choice(args, "provider", PROVIDERS, { required: args.provider !== undefined });
  const askedModel = args.model === undefined ? undefined : args.model === null ? null : text(args, "model", { required: true });
  const askedEffort =
    args.effort === undefined ? undefined : args.effort === null ? null : choice(args, "effort", EFFORTS, { required: true });
  const slotChanging = askedModel !== undefined || askedEffort !== undefined;
  const legacyRouting = !reset && !slotChanging && args.default_provider === undefined;
  const askedRouting = legacyRouting ? askedProvider : choice(args, "default_provider", PROVIDERS, { required: args.default_provider !== undefined });
  if (reset && (slotChanging || askedRouting !== undefined)) {
    throw new ToolError('Use either "reset" or "model"/"effort"/"default_provider", not both; "provider" picks the slot reset drops.');
  }
  if (askedProvider === null && !legacyRouting) {
    throw new ToolError('Use "provider": null with "kind" alone to clear its routing provider.');
  }
  const changing = reset || slotChanging || askedRouting !== undefined;
  if (changing && args.kind === undefined) {
    throw new ToolError('To change or reset a choice, name the "kind" it belongs to.');
  }
  if (slotChanging && askedProvider === undefined) {
    throw new ToolError('Name the "provider" whose slot the model or effort belongs to: "codex" or "kimi".');
  }

  const warnings = [];
  if (changing) {
    const kind = kinds[0];
    const all = storedChoices();
    if (reset && !askedProvider) {
      delete all[kind];
    } else {
      const entry = all[kind] ?? {};
      if (reset) {
        delete entry[askedProvider];
      } else if (slotChanging) {
        // The values must hold water before they are saved, the way settleChoice checks them before a job.
        const provider = askedProvider;
        const slot = { ...entry[provider] };
        if (askedModel !== undefined) slot.model = askedModel;
        if (askedEffort !== undefined) slot.effort = askedEffort;
        const { models } = await catalogKnowing(provider, slot.model);
        const selectable = models?.filter((entry) => !entry.hidden) ?? null;
        const listed = models?.find((item) => item.id === slot.model);
        if (slot.model && selectable && (!listed || listed.hidden)) {
          throw new ToolError(
            `The model "${slot.model}" is not available to ${PROVIDER_LABELS[provider]}.` + chooseFrom(provider, selectable),
          );
        }
        // When the catalog cannot confirm an id, its prefix can still reveal a model from the other provider.
        if (slot.model && !listed) {
          if (provider === "codex" && KIMI_MODEL_PATTERN.test(slot.model)) {
            throw new ToolError(
              `The model "${slot.model}" is a Kimi Code model and does not fit provider "codex". Save a Codex model or reset the model.`,
            );
          }
          if (provider === "kimi" && CODEX_MODEL_PATTERN.test(slot.model)) {
            throw new ToolError(
              `The model "${slot.model}" is a Codex model and does not fit provider "kimi". Save a Kimi model or reset the model.`,
            );
          }
        }
        if (slot.effort && selectable) {
          const configured = provider === "kimi" ? await kimiDefaults() : await codexDefaults();
          const pluginModel = provider === "codex" ? envDefaults(kind).model : null;
          // The Codex catalog names the CLI's default model; for Kimi the config alone can, as in settleChoice.
          const chosen =
            slot.model ?? pluginModel ?? configured.model ?? (provider === "codex" ? models.find((entry) => entry.isDefault)?.id : null);
          const entry = chosen ? selectable.find((item) => item.id === chosen) : null;
          // Both providers run with the saved effort, so it has to be one the model supports.
          if (entry && !entry.efforts.includes(slot.effort)) {
            throw new ToolError(`Model ${chosen} does not support the effort "${slot.effort}".${effortsOf(entry)}`);
          }
        }
        if (!selectable && (slot.model || slot.effort)) {
          warnings.push("the model list is unavailable, so the values are saved unchecked");
        }
        entry[provider] = slot;
      }
      if (askedRouting === null) delete entry.provider;
      else if (askedRouting !== undefined) entry.provider = askedRouting;
      if (Object.keys(entry).length) all[kind] = entry;
      else delete all[kind];
    }
    saveStoredChoices(all);
  }

  const readings = await bothCatalogs();
  const { choices, routing } = await defaultChoices(readings);
  const reported = choices.filter((item) => kinds.includes(item.kind));
  const lines = [];
  if (changing) {
    const target = askedRouting !== undefined && !slotChanging && !reset
      ? `${KIND_LABELS[kinds[0]]} routing`
      : reset
        ? askedProvider
          ? `the saved ${PROVIDER_LABELS[askedProvider]} choice for ${KIND_LABELS[kinds[0]]}`
          : `the saved choice for ${KIND_LABELS[kinds[0]]}`
        : `the ${PROVIDER_LABELS[askedProvider]} choice for ${KIND_LABELS[kinds[0]]}`;
    lines.push(`${reset || askedRouting === null ? "Dropped" : askedRouting !== undefined && !slotChanging ? "Set" : "Saved"} ${target}.`);
    if (warnings.length) lines.push(`Warning: ${warnings.join("; ")}.`);
  }
  lines.push(...describeDefaults(reported, routing));
  const { models, error } = readings.codex;
  if (!models && !changing) {
    lines.push(`The Codex model list is unavailable right now (${error}), so saved values were not checked against it.`);
  }
  return textResult(lines.join("\n"), false, {
    defaults: reported,
    routing,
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
