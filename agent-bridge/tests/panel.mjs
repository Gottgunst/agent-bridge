// Scenario for the session panel: the page is served as a resource, and status, usage and jobs come as data next
// to the text. Spends no quota: the bridge talks to the stand-in for Codex (tests/fake-codex.mjs).
// Usage: node tests/panel.mjs               check the data
//        node tests/panel.mjs --serve 4173  the same, then serve the page in a stand-in host for a browser
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect, jobIdOf } from "./client.mjs";
import { createRepository, kimiLauncher, standInEnvironment } from "./stand.mjs";

const plugin = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const serving = args.includes("--serve");
const port = Number(args[args.indexOf("--serve") + 1]) || 4173;
const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-bridge-panel-"));
// The final event of every job arrives without its newline; only a bridge that flushes the tail reports the tokens.
const standIn = standInEnvironment(scratch, { FAKE_CODEX_TAIL_LESS: "1" });

let failed = 0;
function check(name, condition, detail = "") {
  if (condition) console.log(`  ok    ${name}`);
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const client = await connect({ env: standIn });
const call = (name, arguments_) => client.call(name, arguments_);
// The second bridge, with plugin settings of its own, for the precedence of saved choices.
let second = null;
// The third bridge, with two job slots, for the two providers running side by side.
let duo = null;
const extraBridges = [];

// The server stops its jobs on the way out; only then can its files go.
async function finish(code) {
  for (const closing of [client, second, duo, ...extraBridges].filter(Boolean)) {
    closing.close();
    await closing.exited;
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(scratch, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt > 20) {
        console.log(`the scratch directory stayed behind: ${error.message}`);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  process.exit(code);
}

try {
  // A repository for the execution job, with one commit to branch a worktree from.
  const repo = createRepository(scratch);

  console.log("resource");
  const resources = await client.request("resources/list");
  const [resource] = resources.resources;
  check("one resource, the panel page", resources.resources.length === 1 && resource.uri === "ui://agent-bridge/panel.html");
  check("mime type of an MCP Apps page", resource.mimeType === "text/html;profile=mcp-app");
  const page = await client.request("resources/read", { uri: resource.uri });
  const html = page.contents[0].text;
  check("the page is the file of the plugin", html === readFileSync(path.join(plugin, "ui", "panel.html"), "utf8"));
  check("the page starts the handshake and calls tools", html.includes('"ui/initialize"') && html.includes('"tools/call"'));
  check("the page loads nothing from outside", !/<script[^>]+src=|<link[^>]+href=/i.test(html));
  check("no border is asked for", resource._meta?.ui?.prefersBorder === false);
  const unknown = await client.request("resources/read", { uri: "ui://agent-bridge/other.html" }).then(
    () => null,
    (error) => error.message,
  );
  check("an unknown resource is refused", /^-32002/.test(unknown ?? ""), String(unknown));
  const capabilities = client.initialized.capabilities;
  check("the server declares resources", Boolean(capabilities.resources));

  console.log("status");
  const status = await call("codex_status");
  check("status is no error", !status.isError, status.text.slice(0, 200));
  check("status carries data", status.data?.found === true && status.data.loggedIn === true && typeof status.data.version === "string");
  check("kimi is reported too", status.data?.providers?.kimi?.found === true && status.data.providers.kimi.catalogError === null);
  // The list is whatever the CLI printed in `provider list`, with the names of its own picker.
  const kimiModels = status.data?.providers?.kimi?.models ?? [];
  const kimiModel = (id) => kimiModels.find((model) => model.id === id);
  check(
    "the kimi models are the CLI's list, under the names it shows",
    kimiModels.length === 7 && kimiModel("kimi-code/kimi-for-coding")?.displayName === "K2.8 Preview" &&
      kimiModel("kimi-code/k3")?.displayName === "K3 (Retiring Dec 18)" &&
      kimiModel("kimi-code/kimi-for-coding-highspeed")?.efforts?.length === 0 &&
      kimiModel("gpt-stand-alias")?.efforts?.join(",") === "low,high,max" &&
      kimiModels.filter((model) => model.isDefault).map((model) => model.id).join(",") === "kimi-code/kimi-for-coding" &&
      status.text.includes("- kimi-code/kimi-for-coding — K2.8 Preview (Kimi default). 1,048,576 tokens of context. Efforts: low, high, max.") &&
      status.text.includes("- kimi-code/kimi-for-coding-highspeed — K2.7 Code Highspeed. 262,144 tokens of context."),
    `${JSON.stringify(kimiModels)} | ${status.text.slice(-500)}`,
  );
  const kimiConfigFile = path.join(standIn.KIMI_CODE_HOME, "config.toml");
  const kimiConfig = readFileSync(kimiConfigFile, "utf8");
  const kimiCatalogLog = path.join(standIn.FAKE_KIMI_HOME, "provider-list.log");
  const catalogReads = readFileSync(kimiCatalogLog, "utf8");
  try {
    writeFileSync(kimiConfigFile, kimiConfig.replace(
      'default_model = "kimi-code/kimi-for-coding"',
      'default_model = "kimi-code/kimi-for-coding-highspeed"',
    ));
    const changedDefault = await call("codex_status");
    const marked = changedDefault.data?.providers?.kimi?.models?.filter((model) => model.isDefault);
    check(
      "the Kimi default follows the config while the catalog stays cached",
      readFileSync(kimiCatalogLog, "utf8") === catalogReads &&
        marked?.map((model) => model.id).join(",") === "kimi-code/kimi-for-coding-highspeed" &&
        changedDefault.data?.defaults?.find((row) => row.kind === "plan" && row.provider === "kimi")?.model === marked[0].id &&
        changedDefault.text.includes("- kimi-code/kimi-for-coding-highspeed — K2.7 Code Highspeed (Kimi default).") &&
        !changedDefault.text.includes("K2.8 Preview (Kimi default)"),
      `${JSON.stringify(marked)} | ${changedDefault.text.slice(-700)}`,
    );
  } finally {
    writeFileSync(kimiConfigFile, kimiConfig);
  }
  check(
    "six slot choices with sources",
    status.data?.defaults?.length === 6 &&
      status.data.defaults.every((choice) => choice.kind && choice.provider && typeof choice.model === "string"),
  );
  check("routing names codex everywhere by default", Object.values(status.data.routing).join(",") === "codex,codex,codex");
  check("visible models only", status.data?.models?.length === 3 && status.data.models.every((model) => model.id !== "gpt-internal"));
  check(
    "the text still names the defaults",
    status.text.includes("Defaults, changeable in the session panel") &&
      status.text.includes("Planning: Codex runs by default") &&
      status.text.includes("Planning (Kimi): model"),
  );

  console.log("usage");
  const usage = await call("codex_usage");
  check("usage carries both windows", usage.data?.plan?.windows?.map((window) => window.id).join(",") === "fiveHour,weekly");
  const [fiveHour, weekly] = usage.data.plan.windows;
  check("window percentages and reset times", fiveHour.usedPercent === 17 && fiveHour.windowMinutes === 300 && weekly.resetsAt > Date.now() / 1000);
  check("credits and token statistics", usage.data.plan.resetCredits === 2 && usage.data.plan.credits === "1250" && usage.data.tokens?.today === 84320);
  check("the text is unchanged in shape", usage.text.startsWith("ChatGPT plan: plus") && usage.text.includes("5-hour window: 17% used"));

  console.log("defaults");
  const defaultsListed = await call("codex_defaults");
  check("all slots are reported with the models", defaultsListed.data?.defaults?.length === 6 && defaultsListed.data.models?.length === 3);
  const codexRow = (kind, source = defaultsListed) => source.data.defaults.find((choice) => choice.kind === kind && choice.provider === "codex");
  const kimiRow = (kind, source = defaultsListed) => source.data.defaults.find((choice) => choice.kind === kind && choice.provider === "kimi");
  check(
    "without a saved choice the configs provide both slots",
    codexRow("plan").model === "gpt-6.2-sol" && codexRow("plan").modelSource === "Codex config" &&
      kimiRow("plan").model === "kimi-code/kimi-for-coding" && kimiRow("plan").modelSource === "Kimi config",
  );
  const refusedModel = await call("codex_defaults", { kind: "plan", provider: "codex", model: "gpt-nope" });
  check("an unknown model is refused with the account's list", refusedModel.isError && refusedModel.text.includes("gpt-6-luna"));
  const refusedEffort = await call("codex_defaults", { kind: "plan", provider: "codex", model: "gpt-6-luna", effort: "xhigh" });
  check("an effort the model does not support is refused", refusedEffort.isError && refusedEffort.text.includes("low, medium, high"));
  const saved = await call("codex_defaults", { kind: "plan", provider: "codex", model: "gpt-6-luna", effort: "low" });
  check(
    "a saved choice is echoed with the panel as its source",
    !saved.isError && saved.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex").model === "gpt-6-luna" &&
      saved.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex").modelSource === "bridge panel",
  );
  const seen = await call("codex_status");
  const savedChoice = seen.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check(
    "status shows the saved choice and leaves the other slots alone",
    savedChoice.model === "gpt-6-luna" && savedChoice.modelSource === "bridge panel" &&
      seen.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "kimi").modelSource === "Kimi config" &&
      seen.data.defaults.find((choice) => choice.kind === "review" && choice.provider === "codex").modelSource === "Codex config",
  );
  check(
    "the choice lives in the settings file of the bridge home",
    JSON.parse(readFileSync(path.join(scratch, "bridge-home", "settings.json"), "utf8")).plan.codex.model === "gpt-6-luna",
  );
  const pinned = await call("codex_defaults", { kind: "plan", provider: "codex", model: null, effort: null });
  check(
    "nulls pin the choice to codex itself",
    pinned.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex").model === null &&
      pinned.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex").modelSource === "bridge panel",
  );
  const dropped = await call("codex_defaults", { kind: "plan", provider: "codex", reset: true });
  const back = dropped.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check("a reset returns the slot to the codex config", !dropped.isError && back.model === "gpt-6.2-sol" && back.modelSource === "Codex config");
  const routed = await call("codex_defaults", { kind: "review", default_provider: "kimi" });
  check("the routing provider is saved and reported", !routed.isError && routed.data.routing.review === "kimi" && routed.text.includes("Review: Kimi runs by default"));
  const backToCodex = await call("codex_defaults", { kind: "review", default_provider: "codex" });
  check("the routing provider comes back", backToCodex.data.routing.review === "codex");
  const kimiSlot = await call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3.1-pro" });
  const legacyRoute = await call("codex_defaults", { kind: "review", provider: "kimi" });
  const clearedRoute = await call("codex_defaults", { kind: "review", provider: null });
  check(
    "the legacy provider-only call changes routing and null clears it without changing the slots",
    kimiSlot.data?.routing.review === "codex" && legacyRoute.data?.routing.review === "kimi" &&
      clearedRoute.data?.routing.review === "codex" && kimiRow("review", clearedRoute).model === "kimi-code/k3.1-pro",
  );
  const invalidSlot = await call("codex_defaults", { kind: "review", default_provider: "kimi", provider: "kimi", model: "gpt-nope" });
  const afterInvalidSlot = await call("codex_defaults", { kind: "review" });
  check("a rejected slot change leaves the routing alone", invalidSlot.isError && afterInvalidSlot.data.routing.review === "codex");

  console.log("defaults beat the plugin settings");
  const pluginEnvironment = standInEnvironment(path.join(scratch, "prio"), {
    AGENT_BRIDGE_PLAN_MODEL: "gpt-6.3-astra",
    AGENT_BRIDGE_PLAN_EFFORT: "high",
    AGENT_BRIDGE_REVIEW_PROVIDER: "kimi",
  });
  second = await connect({ env: pluginEnvironment });
  const fallback = await second.call("codex_defaults");
  const fallbackRow = fallback.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check("the plugin settings are the fallback", fallbackRow.model === "gpt-6.3-astra" && fallbackRow.modelSource === "plugin settings" && fallbackRow.effortSource === "plugin settings");
  await second.call("codex_defaults", { kind: "plan", provider: "codex", model: "gpt-6.2-sol" });
  const beaten = await second.call("codex_defaults");
  const beatenRow = beaten.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check("a saved choice beats the plugin settings", beatenRow.model === "gpt-6.2-sol" && beatenRow.modelSource === "bridge panel" && beatenRow.effortSource === "plugin settings");
  const secondWork = mkdtempSync(path.join(scratch, "prio-work-"));
  const proving = await second.call("codex_plan", { objective: "проверка выбора по умолчанию", cwd: secondWork, wait_ms: 0 });
  let provingJob;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const { data } = await second.call("codex_job", { job_id: jobIdOf(proving.text), wait_ms: 1000 });
    provingJob = data.job;
    if (provingJob.status !== "queued" && provingJob.status !== "running") break;
  }
  check("a job runs with the saved model without naming it", provingJob?.status === "completed" && provingJob.model === "gpt-6.2-sol", JSON.stringify(provingJob?.model));
  const restored = await second.call("codex_defaults", { kind: "plan", provider: "codex", reset: true });
  const restoredRow = restored.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check("the reset hands the slot back to the plugin settings", restoredRow.model === "gpt-6.3-astra" && restoredRow.modelSource === "plugin settings");
  // Nothing is saved for the model any more, so an effort is checked against the plugin setting's model, not the codex config's.
  const savedEffort = await second.call("codex_defaults", { kind: "plan", provider: "codex", effort: "ultra" });
  const savedEffortRow = savedEffort.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check("an effort is checked against the model the job would run with", !savedEffort.isError && savedEffortRow.effort === "ultra", savedEffort.text);
  const pluginSettingsFile = path.join(pluginEnvironment.AGENT_BRIDGE_HOME, "settings.json");
  const pluginChoices = JSON.parse(readFileSync(pluginSettingsFile, "utf8"));
  pluginChoices.review = { model: "kimi-code/k3.1-pro", effort: "low" };
  writeFileSync(pluginSettingsFile, JSON.stringify(pluginChoices));
  const inheritedKimi = await second.call("codex_defaults", { kind: "review" });
  const inheritedSlot = kimiRow("review", inheritedKimi);
  check(
    "a flat Kimi choice inherits its old routing from the plugin settings",
    inheritedKimi.data.routing.review === "kimi" && inheritedSlot.model === "kimi-code/k3.1-pro" &&
      inheritedSlot.modelSource === "bridge panel" && inheritedSlot.effortSource === "Kimi config" &&
      codexRow("review", inheritedKimi).modelSource === "Codex config",
    inheritedKimi.text,
  );

  console.log("jobs");
  const work = mkdtempSync(path.join(scratch, "work-"));
  const plan = await call("codex_plan", { objective: "Спроектировать панель моста", cwd: work, model: "gpt-6.3-astra", effort: "high", wait_ms: 30000 });
  const review = await call("codex_review", { cwd: repo, scope: "uncommitted", model: "gpt-6.2-sol", effort: "medium", wait_ms: 30000 });
  const failing = await call("codex_plan", { objective: "FAKE:fail сломать задание", cwd: work, wait_ms: 30000 });
  const run = await call("codex_run", { objective: "FAKE:run добавить NOTES.md", cwd: repo, wait_ms: 30000 });
  check("plan finished with data", plan.data?.job?.status === "completed" && plan.data.job.result.includes("## План") && plan.data.job.tokens?.input === 88213);
  check("plan reports its model and command count", plan.data.job.model === "gpt-6.3-astra" && plan.data.job.commands === 3);
  check("review finished with data", review.data?.job?.status === "completed" && review.data.job.result.includes("[P1]"));
  check("failed job is an error with its reason", failing.isError && failing.data.job.status === "failed" && /overloaded/.test(failing.data.job.error));
  check(
    "execution reports the branch and the commit",
    run.data?.job?.status === "completed" && /^codex\//.test(run.data.job.branch) && run.data.job.committed === true && /Commit:/.test(run.data.job.changes),
  );

  const slow = await call("codex_plan", { objective: "FAKE:slow долгий план", cwd: work, wait_ms: 0 });
  await new Promise((resolve) => setTimeout(resolve, 3200));
  const listed = await call("codex_job", { wait_ms: 0 });
  const jobs = listed.data.jobs;
  check("the list is newest first", jobs.map((job) => job.id).join() === [jobIdOf(slow.text), run.data.job.id, failing.data.job.id, review.data.job.id, plan.data.job.id].join());
  const live = jobs[0];
  check("a running job shows its activity", live.status === "running" && /powershell|Get-Content|rg -n|git diff|npm test/.test(live.activity ?? "") && live.commands >= 1);
  check("a running job carries no result", live.result === undefined && live.error === null);
  check("a finished job in the list carries no result either", jobs[1].result === undefined);

  const stopped = await call("codex_job", { job_id: live.id, action: "cancel", wait_ms: 10000 });
  check("a stopped job says so", stopped.data?.job?.status === "cancelled" && stopped.isError);
  const fetched = await call("codex_job", { job_id: plan.data.job.id, wait_ms: 0 });
  check("one job is read with its result", fetched.data?.job?.result.includes("## План") && fetched.data.job.usageAfter?.fiveHour === 17);

  console.log("a run that never completes");
  const abandoned = await call("codex_run", { objective: "FAKE:slow незаконченное исполнение", cwd: repo, wait_ms: 0 });
  const abandonedId = jobIdOf(abandoned.text);
  let abandonedView;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const listed_ = await call("codex_job", { wait_ms: 300 });
    abandonedView = listed_.data.jobs.find((job) => job.id === abandonedId);
    if (abandonedView?.status === "running" && abandonedView.worktree) break;
  }
  check("a started run works in a worktree of the bridge", Boolean(abandonedView?.worktree) && existsSync(abandonedView.worktree), String(abandonedView?.worktree));
  const abandonedBranch = abandonedView.branch;
  const abandonedStop = await call("codex_job", { job_id: abandonedId, action: "cancel", wait_ms: 10000 });
  check("the stopped run is cancelled", abandonedStop.data?.job?.status === "cancelled");
  check("the worktree of the cancelled run is removed", !existsSync(abandonedView.worktree), abandonedView.worktree);
  const branchLeft = spawnSync("git", ["-C", repo, "branch", "--list", abandonedBranch], { encoding: "utf8" }).stdout.trim();
  check("the branch of the cancelled run is removed too", branchLeft === "", branchLeft);

  console.log("review then fix");
  // The chain the /codex-fix flow runs: the findings of the review become an in-place run that changes files.
  const fixed = await call("codex_run", {
    objective: "Исправить подтверждённые замечания ревью",
    context: review.data.job.result,
    cwd: repo,
    where: "in-place",
    wait_ms: 30000,
  });
  check("an in-place fix run completes outside any worktree", fixed.data?.job?.status === "completed" && fixed.data.job.branch === null && fixed.data.job.worktree === null, JSON.stringify({ branch: fixed.data?.job?.branch, worktree: fixed.data?.job?.worktree }));
  check("the fix is left uncommitted next to the user's work", fixed.data.job.committed === false && /REVIEW-FIXES\.md/.test(fixed.data.job.changes ?? ""), JSON.stringify({ status: fixed.data?.job?.status, committed: fixed.data?.job?.committed, changes: fixed.data?.job?.changes }));

  console.log("kimi");
  const spaced = mkdtempSync(path.join(scratch, "kimi launcher "));
  const spacedClient = await connect({ env: { ...standIn, AGENT_BRIDGE_KIMI: kimiLauncher(spaced) } });
  try {
    const spacedStatus = await spacedClient.call("codex_status");
    const kimi = spacedStatus.data?.providers?.kimi;
    check("a kimi launcher in a path with spaces reports its version", kimi?.found === true && kimi.version === "2.10.1-fake", spacedStatus.text);
  } finally {
    spacedClient.close();
    await spacedClient.exited;
  }
  // The same jobs on the second provider, through the tools pinned to it and the saved provider of a kind.
  const kimiPlan = await call("kimi_plan", { objective: "Спланировать поддержку Kimi", cwd: work, wait_ms: 30000 });
  check(
    "a kimi plan finishes with a session id",
    kimiPlan.data?.job?.status === "completed" && kimiPlan.data.job.provider === "kimi" && /^sess-fake-/.test(kimiPlan.data.job.threadId ?? ""),
    JSON.stringify({ status: kimiPlan.data?.job?.status, threadId: kimiPlan.data?.job?.threadId, error: kimiPlan.data?.job?.error }),
  );
  check("the kimi result carries no plan usage", kimiPlan.data.job.usageAfter === null && !kimiPlan.text.includes("Plan usage:"));
  check("the kimi text names the provider", kimiPlan.text.startsWith("Kimi plan finished"));
  const kimiAuth = await call("kimi_plan", { objective: "FAKE:auth", cwd: work, wait_ms: 30000 });
  check(
    "a kimi login failure includes the reason from stderr",
    kimiAuth.isError && kimiAuth.data?.job?.status === "failed" && kimiAuth.data.job.error?.includes("Not logged in"),
    kimiAuth.text,
  );
  // A flat choice written before the slots existed migrates to the codex slot; the kimi slot stays empty and
  // Kimi picks its own model. A foreign model named explicitly is still a refusal.
  writeFileSync(path.join(scratch, "bridge-home", "settings.json"), JSON.stringify({ review: { model: "gpt-6.2-sol", effort: "high" } }));
  const migrated = await call("codex_defaults");
  const migratedCodex = migrated.data.defaults.find((choice) => choice.kind === "review" && choice.provider === "codex");
  const migratedKimi = migrated.data.defaults.find((choice) => choice.kind === "review" && choice.provider === "kimi");
  check(
    "an old flat choice migrates to the codex slot",
    migratedCodex.model === "gpt-6.2-sol" && migratedCodex.modelSource === "bridge panel" &&
      migratedKimi.model === "kimi-code/kimi-for-coding" && migratedKimi.modelSource === "Kimi config",
    JSON.stringify({ codex: migratedCodex, kimi: migratedKimi }),
  );
  const migratedReview = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], wait_ms: 30000 });
  check(
    "the migrated codex slot does not reach the kimi job",
    migratedReview.data?.job?.status === "completed" && (migratedReview.data.job.notes ?? []).length === 0,
    JSON.stringify({ error: migratedReview.data?.job?.error, notes: migratedReview.data?.job?.notes }),
  );
  await call("codex_defaults", { kind: "review", provider: "codex", reset: true });
  const foreignNamed = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], model: "gpt-6.2-sol", wait_ms: 0 });
  check(
    "a foreign model named explicitly is refused with the existing provider hint",
    foreignNamed.isError && foreignNamed.text.includes('Pass provider "codex", or call codex_plan, codex_review or codex_run.'),
    foreignNamed.text,
  );
  const alias = "gpt-stand-alias";
  const namedAlias = await call("kimi_plan", { objective: "алиас из каталога Kimi", cwd: work, model: alias, effort: "low", wait_ms: 30000 });
  check("a Codex-shaped alias from the Kimi catalog can be named", namedAlias.data?.job?.status === "completed" && namedAlias.data.job.model === alias, namedAlias.text);
  const savedAlias = await call("codex_defaults", { kind: "plan", provider: "kimi", model: alias, effort: "low" });
  check("a Codex-shaped alias from the Kimi catalog can be saved", !savedAlias.isError && kimiRow("plan", savedAlias).model === alias, savedAlias.text);
  const aliasFromSlot = await call("kimi_plan", { objective: "алиас из слота Kimi", cwd: work, wait_ms: 30000 });
  check("the saved Kimi alias reaches the job", aliasFromSlot.data?.job?.status === "completed" && aliasFromSlot.data.job.model === alias, aliasFromSlot.text);
  // A flat choice of the days of one provider: its provider becomes the routing, and its model goes to that
  // provider's slot. Its effort stays out of the Kimi slot: Kimi took none when it was saved.
  writeFileSync(
    path.join(scratch, "bridge-home", "settings.json"),
    JSON.stringify({ plan: { provider: "kimi", model: "kimi-code/k3.1-pro", effort: "high" } }),
  );
  const legacy = await call("codex_defaults");
  const legacyKimi = legacy.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "kimi");
  const legacyCodex = legacy.data.defaults.find((choice) => choice.kind === "plan" && choice.provider === "codex");
  check(
    "an old flat choice of Kimi migrates to the kimi slot and its routing",
    legacy.data.routing.plan === "kimi" && legacyKimi.model === "kimi-code/k3.1-pro" && legacyKimi.modelSource === "bridge panel" &&
      legacyKimi.effortSource === "Kimi config" && legacyCodex.modelSource === "Codex config",
    JSON.stringify({ routing: legacy.data.routing.plan, kimi: legacyKimi, codex: legacyCodex }),
  );
  const legacyJob = await call("codex_plan", { objective: "план по старому выбору", cwd: work, wait_ms: 30000 });
  check(
    "the migrated kimi slot reaches the job without an effort note",
    legacyJob.data?.job?.status === "completed" && legacyJob.data.job.provider === "kimi" && (legacyJob.data.job.notes ?? []).length === 0,
    JSON.stringify({ error: legacyJob.data?.job?.error, notes: legacyJob.data?.job?.notes }),
  );
  await call("codex_defaults", { kind: "plan", reset: true });
  // A saved model the CLI's list no longer knows is refused whatever its name looks like: it is not taken for
  // the other provider's and swapped for the CLI's own.
  writeFileSync(
    path.join(scratch, "bridge-home", "settings.json"),
    JSON.stringify({ plan: { kimi: { model: "gpt-6.2-sol", effort: "low" } } }),
  );
  const goneSaved = await call("kimi_plan", { objective: "не туда", cwd: work, wait_ms: 0 });
  check(
    "a saved model missing from the CLI's list is refused whatever its name",
    goneSaved.isError && goneSaved.text.includes('has the model "gpt-6.2-sol", which is not available to Kimi.'),
    goneSaved.text,
  );
  await call("codex_defaults", { kind: "plan", reset: true });
  const kimiResumed = await call("kimi_plan", { objective: "Уточни план Kimi", cwd: work, thread_id: kimiPlan.data.job.threadId, wait_ms: 30000 });
  check("a kimi follow-up resumes its session", kimiResumed.data?.job?.status === "completed" && kimiResumed.data.job.threadId === kimiPlan.data.job.threadId, kimiResumed.data?.job?.error ?? "");
  const kimiReview = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], wait_ms: 30000 });
  check("a kimi files review finishes", kimiReview.data?.job?.status === "completed" && kimiReview.data.job.provider === "kimi", kimiReview.data?.job?.error ?? "");
  const kimiRun = await call("kimi_run", { objective: "FAKE:run добавить NOTES.md", cwd: repo, wait_ms: 30000 });
  check(
    "a kimi run branches kimi/ and commits",
    kimiRun.data?.job?.status === "completed" && /^kimi\//.test(kimiRun.data.job.branch) && kimiRun.data.job.committed === true,
    JSON.stringify({ status: kimiRun.data?.job?.status, branch: kimiRun.data?.job?.branch, committed: kimiRun.data?.job?.committed }),
  );

  const wrongModel = await call("codex_plan", { objective: "не туда", cwd: work, model: "kimi-code/kimi-for-coding", wait_ms: 0 });
  check("a kimi model on codex is refused with a hint", wrongModel.isError && wrongModel.text.includes('provider "kimi"'));
  const wrongProviderModel = await call("kimi_plan", { objective: "не туда", cwd: work, model: "gpt-6-luna", wait_ms: 0 });
  check("a codex model on kimi is refused with a hint", wrongProviderModel.isError && wrongProviderModel.text.includes('provider "codex"'));
  const platformOnly = await call("kimi_plan", { objective: "не туда", cwd: work, model: "kimi-k2-thinking", wait_ms: 0 });
  check("a platform-only kimi model is refused with the list", platformOnly.isError && platformOnly.text.includes("kimi-code/k3.1-pro"));
  // The list is the CLI's alone: a model it lists can be saved, whatever any bridge release knew.
  const listedOnly = await call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3-256k" });
  check("a model only the CLI's list knows can be saved", !listedOnly.isError, listedOnly.text);
  await call("codex_defaults", { kind: "review", provider: "kimi", reset: true });

  console.log("kimi models the CLI gains while the bridge runs");
  // The TUI writes a model the plan has just started to offer into the config while the bridge runs. The list
  // is the CLI's, read from those tables, so the next status reads it again and the panel gets the model. A list
  // can be behind for a reason the config does not show as well: a model is read for once more before a refusal.
  const gainedFile = path.join(scratch, "gained-catalog.json");
  // What the CLI comes to offer while the bridge runs: the picker name is what the status shows.
  const gainedNames = { "k3.2-flash": "K3.2 Flash", "k3.3-next": "K3.3 Next", "k3.4-late": "K3.4 Late" };
  const offer = (...aliases) =>
    writeFileSync(
      gainedFile,
      JSON.stringify(
        Object.fromEntries(
          aliases.map((alias) => [
            `kimi-code/${alias}`,
            { provider: "managed:kimi-code", model: alias, displayName: gainedNames[alias], supportEfforts: ["low", "high", "max"] },
          ]),
        ),
      ),
    );
  const gainedFail = path.join(scratch, "gained-catalog-fail");
  const gainedStand = standInEnvironment(path.join(scratch, "gained-kimi"), {
    FAKE_KIMI_CATALOG: gainedFile,
    FAKE_KIMI_CATALOG_FAIL: gainedFail,
  });
  const growing = await connect({ env: gainedStand });
  extraBridges.push(growing);
  const gainedLog = path.join(gainedStand.FAKE_KIMI_HOME, "provider-list.log");
  const listReads = () => readFileSync(gainedLog, "utf8").trim().split("\n").length;
  const gainedConfigFile = path.join(gainedStand.KIMI_CODE_HOME, "config.toml");
  const kimiModelsOf = (reading) => reading.data?.providers?.kimi?.models ?? [];
  await growing.call("codex_status");
  const beforeGain = listReads();
  offer("k3.2-flash");
  writeFileSync(
    gainedConfigFile,
    `${readFileSync(gainedConfigFile, "utf8")}\n[models."kimi-code/k3.2-flash"]\nprovider = "managed:kimi-code"\nmodel = "k3.2-flash"\ndisplay_name = "K3.2 Flash"\n`,
  );
  const gainStatus = await growing.call("codex_status");
  check(
    "a model the CLI wrote into its config is in the next status",
    listReads() === beforeGain + 1 && kimiModelsOf(gainStatus).find((model) => model.id === "kimi-code/k3.2-flash")?.displayName === "K3.2 Flash" &&
      gainStatus.text.includes("- kimi-code/k3.2-flash — K3.2 Flash."),
    `${JSON.stringify(kimiModelsOf(gainStatus).map((model) => model.id))} | reads ${beforeGain} → ${listReads()} | ${gainStatus.text.slice(-300)}`,
  );
  const keptGain = await growing.call("codex_status");
  check(
    "a config that stays as it is keeps the list",
    listReads() === beforeGain + 1 && kimiModelsOf(keptGain).length === kimiModelsOf(gainStatus).length,
    `reads ${beforeGain + 1} → ${listReads()}`,
  );
  // The next models reach the CLI's list without a change of the config: what the kept list lacks is read
  // again before it is refused — when it is saved, and when a job names it.
  offer("k3.2-flash", "k3.3-next");
  const savedLate = await growing.call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3.3-next" });
  const afterSave = listReads();
  check(
    "a model gained since the list was read is saved after one more reading",
    !savedLate.isError && afterSave === beforeGain + 2,
    `${savedLate.text.slice(0, 300)} | reads ${beforeGain + 1} → ${afterSave}`,
  );
  offer("k3.2-flash", "k3.3-next", "k3.4-late");
  const namedLate = await growing.call("kimi_plan", { objective: "модель из свежего списка", cwd: work, model: "kimi-code/k3.4-late", wait_ms: 30000 });
  const lateRun = readFileSync(path.join(gainedStand.FAKE_KIMI_HOME, "runs.log"), "utf8").trim().split("\n").at(-1);
  check(
    "a job naming a model gained since the list was read runs on it",
    namedLate.data?.job?.status === "completed" && namedLate.data.job.provider === "kimi" &&
      listReads() === afterSave + 1 && lateRun.startsWith("kimi-code/k3.4-late "),
    `${JSON.stringify({ status: namedLate.data?.job?.status, error: namedLate.data?.job?.error, run: lateRun })} | reads ${afterSave} → ${listReads()}`,
  );
  const stillUnknown = await growing.call("kimi_plan", { objective: "не туда", cwd: work, model: "kimi-code/no-such-alias", wait_ms: 0 });
  check(
    "a model no reading knows is refused with the fresh list",
    stillUnknown.isError && stillUnknown.text.includes('has the model "kimi-code/no-such-alias", which is not available to Kimi.') &&
      stillUnknown.text.includes("kimi-code/k3.4-late") && listReads() === afterSave + 2,
    stillUnknown.text,
  );
  const knownSaved = await growing.call("codex_defaults", { kind: "plan", provider: "kimi", model: "kimi-code/k3.1-pro" });
  check("a model the kept list knows costs no reading", !knownSaved.isError && listReads() === afterSave + 2, knownSaved.text);
  // A CLI that fails the fresh reading leaves the kept list in place: an older list is better than none.
  writeFileSync(gainedFail, "");
  const refusedKept = await growing.call("kimi_plan", { objective: "не туда", cwd: work, model: "kimi-code/k3.5-unseen", wait_ms: 0 });
  rmSync(gainedFail);
  const afterFailure = listReads();
  const keptStatus = await growing.call("codex_status");
  check(
    "a failed fresh reading leaves the kept list in place",
    refusedKept.isError && refusedKept.text.includes('has the model "kimi-code/k3.5-unseen", which is not available to Kimi.') &&
      afterFailure === afterSave + 3 && keptStatus.data?.providers?.kimi?.catalogError === null &&
      kimiModelsOf(keptStatus).some((model) => model.id === "kimi-code/k3.4-late") && listReads() === afterFailure,
    `${refusedKept.text} | reads ${afterSave + 2} → ${afterFailure} → ${listReads()} | ${JSON.stringify(keptStatus.data?.providers?.kimi?.catalogError)}`,
  );

  console.log("kimi models the CLI cannot list");
  // A Kimi CLI too old for `provider list` leaves the bridge without a list. A named model then passes unchecked
  // and the status says so, the way it does when the Codex list cannot be read.
  const old = await connect({ env: standInEnvironment(path.join(scratch, "old-kimi"), { FAKE_KIMI_NO_PROVIDER_LIST: "1" }) });
  extraBridges.push(old);
  const oldStatus = await old.call("codex_status");
  const unchecked = await old.call("kimi_plan", { objective: "модель без списка", cwd: work, model: "kimi-code/no-such-alias", wait_ms: 30000 });
  check(
    "without a list from the CLI the model passes unchecked, and the status says why",
    oldStatus.data?.providers?.kimi?.found === true && oldStatus.data.providers.kimi.models === null &&
      /unknown command 'provider'/.test(oldStatus.data.providers.kimi.catalogError ?? "") &&
      oldStatus.text.includes("The Kimi model list is unavailable right now") && oldStatus.text.includes("passed to Kimi unchecked") &&
      unchecked.data?.job?.status === "completed",
    `${JSON.stringify(oldStatus.data?.providers?.kimi)} | ${unchecked.text.slice(0, 200)}`,
  );
  // Without a config.toml the CLI is not asked at all — the real one would create the file — and none is made.
  const bare = standInEnvironment(path.join(scratch, "bare-kimi"));
  rmSync(bare.KIMI_CODE_HOME, { recursive: true, force: true });
  const fresh = await connect({ env: bare });
  extraBridges.push(fresh);
  const bareStatus = await fresh.call("codex_status");
  check(
    "without a Kimi config the CLI is not asked for a list, and no config is made",
    bareStatus.data?.providers?.kimi?.models === null && /no config/.test(bareStatus.data.providers.kimi.catalogError ?? "") &&
      !existsSync(bare.KIMI_CODE_HOME) && !existsSync(path.join(bare.FAKE_KIMI_HOME, "provider-list.log")),
    JSON.stringify(bareStatus.data?.providers?.kimi),
  );
  // A CLI that lists no model at all refuses every named model, without pointing at an empty list.
  const emptied = await connect({ env: standInEnvironment(path.join(scratch, "no-models"), { FAKE_KIMI_NO_MODELS: "1" }) });
  extraBridges.push(emptied);
  const emptiedStatus = await emptied.call("codex_status");
  const namedAnyway = await emptied.call("kimi_plan", { objective: "модель без списка", cwd: work, model: "kimi-code/k3.1-pro", wait_ms: 0 });
  check(
    "a CLI that lists no model refuses every named model without a list",
    emptiedStatus.data?.providers?.kimi?.models?.length === 0 && emptiedStatus.text.includes("The Kimi CLI lists no model; run `kimi login`") &&
      namedAnyway.isError && /not available to Kimi\. The Kimi CLI lists no model; codex_status says why\./.test(namedAnyway.text),
    `${JSON.stringify(emptiedStatus.data?.providers?.kimi)} | ${namedAnyway.text}`,
  );
  const malformed = await connect({ env: standInEnvironment(path.join(scratch, "bad-models"), { FAKE_KIMI_BAD_CATALOG_JSON: "1" }) });
  extraBridges.push(malformed);
  const malformedStatus = await malformed.call("codex_status");
  const malformedKimi = malformedStatus.data?.providers?.kimi;
  check(
    "a catalog response that is not JSON says why the list is unavailable",
    malformedKimi?.models === null && malformedKimi.catalogError === "kimi provider list --json printed no JSON",
    JSON.stringify(malformedKimi),
  );

  const pinnedKimi = await call("codex_defaults", { kind: "plan", default_provider: "kimi" });
  check("the routing provider is saved per kind", !pinnedKimi.isError && pinnedKimi.data.routing.plan === "kimi", pinnedKimi.text);
  const clash = await call("codex_defaults", { kind: "review", provider: "kimi", model: "gpt-6.2-sol" });
  check("a saved model must fit its slot's provider", clash.isError && clash.text.includes("is not available to Kimi"), clash.text);
  const routedJob = await call("codex_plan", { objective: "маршрут по умолчанию", cwd: work, wait_ms: 30000 });
  check("codex_plan follows the routing provider", routedJob.data?.job?.status === "completed" && routedJob.data.job.provider === "kimi", JSON.stringify(routedJob.data?.job?.provider));
  const restoredProvider = await call("codex_defaults", { kind: "plan", default_provider: "codex" });
  check("the routing provider comes back to codex", restoredProvider.data.routing.plan === "codex");

  console.log("kimi effort");
  // The effort of a Kimi job is forced through the CLI's environment. It is passed when the bridge was given one —
  // in the call or in the slot — and never when only the Kimi config names one: the stand's config says "high".
  const lastRunIn = (stand) => readFileSync(path.join(stand.FAKE_KIMI_HOME, "runs.log"), "utf8").trimEnd().split("\n").at(-1);
  const lastRun = () => lastRunIn(standIn);
  const effortPlan = await call("kimi_plan", { objective: "усилие из аргумента", cwd: work, model: "kimi-code/k3.1-pro", effort: "low", wait_ms: 30000 });
  check(
    "an effort named in the call reaches the Kimi run",
    effortPlan.data?.job?.status === "completed" && lastRun() === "kimi-code/k3.1-pro low",
    `${effortPlan.data?.job?.error ?? ""} | run: ${lastRun()}`,
  );
  // The follow-up names no model, so the resumed session keeps its own; the effort still travels.
  const effortFollowUp = await call("kimi_plan", { objective: "усилие в продолжении", cwd: work, thread_id: effortPlan.data.job.threadId, effort: "max", wait_ms: 30000 });
  check("a follow-up carries its own effort", effortFollowUp.data?.job?.status === "completed" && lastRun() === "- max", `run: ${lastRun()}`);
  const highspeed = await call("kimi_plan", {
    objective: "сеанс на модели без усилий", cwd: work, model: "kimi-code/kimi-for-coding-highspeed", wait_ms: 30000,
  });
  const highspeedJob = highspeed.data?.job;
  check(
    "the highspeed session starts on a model with no declared efforts",
    highspeedJob?.status === "completed" && Boolean(highspeedJob.threadId) && lastRun() === "kimi-code/kimi-for-coding-highspeed -",
    highspeed.text,
  );
  const highspeedFollowUp = await call("kimi_plan", {
    objective: "усилие в сеансе модели без усилий", cwd: work, thread_id: highspeedJob?.threadId, effort: "low", wait_ms: 30000,
  });
  const resumedHighspeedJob = highspeedFollowUp.data?.job;
  const uncheckedEffortNote = 'The effort "low" is passed to Kimi unchecked: ' +
    "the follow-up runs on the model of its session, which the bridge cannot read.";
  check(
    "a Kimi follow-up with no model carries the effort unchecked",
    resumedHighspeedJob?.status === "completed" && resumedHighspeedJob.threadId === highspeedJob?.threadId && lastRun() === "- low" &&
      resumedHighspeedJob.notes?.includes(uncheckedEffortNote),
    `${highspeedFollowUp.text} | run: ${lastRun()}`,
  );
  const unforced = await call("kimi_plan", { objective: "усилие не задано", cwd: work, wait_ms: 30000 });
  check(
    "with no effort given, the effort of the Kimi config is left to the CLI",
    unforced.data?.job?.status === "completed" && lastRun().endsWith(" -"),
    `run: ${lastRun()}`,
  );
  const unsupportedEffort = await call("kimi_plan", { objective: "не туда", cwd: work, effort: "medium", wait_ms: 0 });
  check(
    "an effort the Kimi model does not support is refused with its efforts",
    unsupportedEffort.isError && unsupportedEffort.text.includes('has the effort "medium", which model kimi-code/kimi-for-coding does not support. Its efforts: low, high, max.'),
    unsupportedEffort.text,
  );
  const undeclaredEffort = await call("kimi_plan", { objective: "не туда", cwd: work, model: "kimi-code/kimi-for-coding-highspeed", effort: "low", wait_ms: 0 });
  check(
    "an effort for a model that declares none is refused",
    undeclaredEffort.isError && undeclaredEffort.text.includes("declares no efforts for it, so none can be passed."),
    undeclaredEffort.text,
  );
  const savedKimiEffort = await call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3.1-pro", effort: "low" });
  const savedKimiEffortRow = kimiRow("review", savedKimiEffort);
  check(
    "a saved Kimi effort is reported with the panel as its source and no warning",
    !savedKimiEffort.isError && savedKimiEffortRow.effort === "low" && savedKimiEffortRow.effortSource === "bridge panel" &&
      savedKimiEffortRow.warnings.length === 0 && !/no effort flag/i.test(savedKimiEffort.text),
    `${savedKimiEffort.text} | ${JSON.stringify(savedKimiEffortRow)}`,
  );
  const savedEffortJob = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], wait_ms: 30000 });
  check("the saved Kimi effort reaches the job", savedEffortJob.data?.job?.status === "completed" && lastRun() === "kimi-code/k3.1-pro low", `run: ${lastRun()}`);
  const refusedKimiEffort = await call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3.1-pro", effort: "medium" });
  check(
    "a saved Kimi effort is checked against the model",
    refusedKimiEffort.isError && refusedKimiEffort.text.includes('does not support the effort "medium"'),
    refusedKimiEffort.text,
  );
  await call("codex_defaults", { kind: "review", provider: "kimi", reset: true });
  // The model a job runs with is the one the status names, also when the choice leaves it to the CLI: the Codex
  // config says gpt-6.2-sol while the catalog marks gpt-6.3-astra.
  const named = await call("codex_status");
  check(
    "a slot left to the CLI names the model a job runs with",
    codexRow("plan", named)?.modelSource === "Codex config" && codexRow("plan", named)?.effectiveModel === "gpt-6.2-sol" &&
      kimiRow("plan", named)?.effectiveModel === "kimi-code/kimi-for-coding",
    JSON.stringify([codexRow("plan", named), kimiRow("plan", named)]),
  );
  // An effort saved beside the CLI's default model is checked against the model the config names at the time:
  // the status warns as soon as that model refuses the effort, the way the next run would.
  const besideCliModel = await call("codex_defaults", { kind: "run", provider: "kimi", model: null, effort: "low" });
  check(
    "an effort can be saved beside the CLI's default model",
    kimiRow("run", besideCliModel)?.model === null && kimiRow("run", besideCliModel)?.effectiveModel === "kimi-code/kimi-for-coding" &&
      kimiRow("run", besideCliModel)?.warnings.length === 0,
    `${besideCliModel.text.slice(-400)} | ${JSON.stringify(kimiRow("run", besideCliModel))}`,
  );
  try {
    writeFileSync(kimiConfigFile, kimiConfig.replace(
      'default_model = "kimi-code/kimi-for-coding"',
      'default_model = "kimi-code/kimi-for-coding-highspeed"',
    ));
    const movedDefault = await call("codex_status");
    check(
      "a saved effort is warned about once the CLI's default model refuses it",
      kimiRow("run", movedDefault)?.effectiveModel === "kimi-code/kimi-for-coding-highspeed" &&
        kimiRow("run", movedDefault)?.warnings.join("|") === "model kimi-code/kimi-for-coding-highspeed does not support this effort",
      `${JSON.stringify(kimiRow("run", movedDefault))} | ${movedDefault.text.slice(-500)}`,
    );
  } finally {
    writeFileSync(kimiConfigFile, kimiConfig);
  }
  await call("codex_defaults", { kind: "run", provider: "kimi", reset: true });
  // An effort variable the bridge merely inherited — from a shell profile, say — speaks for no run: the CLI is
  // told what the bridge chose, or nothing. The name in lower case is the same variable on Windows.
  const effortVariable = process.platform === "win32" ? "kimi_model_thinking_effort" : "KIMI_MODEL_THINKING_EFFORT";
  const strayStand = standInEnvironment(path.join(scratch, "stray-effort"), {
    [effortVariable]: "max",
    AGENT_BRIDGE_REVIEW_MODEL: "gpt-6.3-astra",
  });
  const stray = await connect({ env: strayStand });
  extraBridges.push(stray);
  const refusedConfigEffort = await stray.call("codex_defaults", { kind: "review", provider: "kimi", effort: "medium" });
  check(
    "the Kimi config model validates a saved effort even with a Codex plugin model set",
    refusedConfigEffort.isError &&
      refusedConfigEffort.text.includes('Model kimi-code/kimi-for-coding does not support the effort "medium". Its efforts: low, high, max.'),
    refusedConfigEffort.text,
  );
  await stray.call("kimi_plan", { objective: "без усилия при чужой переменной", cwd: work, wait_ms: 30000 });
  const strayUnforced = lastRunIn(strayStand);
  await stray.call("kimi_plan", { objective: "с усилием при чужой переменной", cwd: work, effort: "low", wait_ms: 30000 });
  check(
    "an inherited effort variable reaches no run, and the chosen effort wins",
    strayUnforced.endsWith(" -") && lastRunIn(strayStand).endsWith(" low"),
    `${strayUnforced} | ${lastRunIn(strayStand)}`,
  );
  // A config that names no default model leaves the effort to the CLI: the mark an earlier catalog read took
  // from the config does not stand in for it.
  const unmarkedStand = standInEnvironment(path.join(scratch, "no-default-model"));
  const unmarkedConfig = path.join(unmarkedStand.KIMI_CODE_HOME, "config.toml");
  writeFileSync(
    unmarkedConfig,
    readFileSync(unmarkedConfig, "utf8").replace(
      'default_model = "kimi-code/kimi-for-coding"',
      'default_model = "kimi-code/kimi-for-coding-highspeed"',
    ),
  );
  const unmarked = await connect({ env: unmarkedStand });
  extraBridges.push(unmarked);
  await unmarked.call("codex_status");
  writeFileSync(unmarkedConfig, readFileSync(unmarkedConfig, "utf8").replace(/^default_model = .*\r?\n/m, ""));
  const unmarkedPlan = await unmarked.call("kimi_plan", { objective: "усилие без модели по умолчанию", cwd: work, effort: "low", wait_ms: 30000 });
  check(
    "a Kimi config without a default model leaves a named effort unchecked",
    unmarkedPlan.data?.job?.status === "completed" && lastRunIn(unmarkedStand) === "- low",
    `${unmarkedPlan.text.slice(0, 300)} | run: ${lastRunIn(unmarkedStand)}`,
  );
  // A follow-up with an effort and no model needs no model list, so a cold cache asks the CLI for none.
  const coldStand = standInEnvironment(path.join(scratch, "cold-catalog"));
  const cold = await connect({ env: coldStand });
  extraBridges.push(cold);
  const coldPlan = await cold.call("kimi_plan", { objective: "сеанс без чтения каталога", cwd: work, wait_ms: 30000 });
  const coldFollowUp = await cold.call("kimi_plan", {
    objective: "продолжение с усилием без чтения каталога", cwd: work, thread_id: coldPlan.data?.job?.threadId, effort: "low", wait_ms: 30000,
  });
  check(
    "a Kimi follow-up with an effort and no model asks for no model list",
    coldFollowUp.data?.job?.status === "completed" && lastRunIn(coldStand) === "- low" &&
      !existsSync(path.join(coldStand.FAKE_KIMI_HOME, "provider-list.log")),
    `${coldFollowUp.text.slice(0, 200)} | run: ${lastRunIn(coldStand)}`,
  );

  console.log("kimi usage");
  // The /usages endpoint of the Kimi API, stood in by a local server; the credentials live in the stand's
  // KIMI_CODE_HOME. The access token lives fifteen minutes, so an expired one is renewed through `kimi login`
  // of the fake CLI, which stores a fresh token where the bridge reads it.
  const usageStub = http.createServer((request, response) => {
    const token = (request.headers.authorization ?? "").replace("Bearer ", "");
    response.writeHead(token === "refused-token" ? 401 : token === "broken-token" ? 500 : 200, { "content-type": "application/json" });
    response.end(
      token === "refused-token"
        ? JSON.stringify({ error: "authorization failed" })
        : JSON.stringify({
            usages: {
              limit_5h: { used_ratio: 0.42, reset_time: new Date(Date.now() + 3 * 3600_000).toISOString() },
              limit_7d: { used_ratio: 0.07, reset_time: new Date(Date.now() + 5 * 86400_000).toISOString() },
              limit_month_total: { used_ratio: 0.2 },
              limit_month_code: { used_ratio: 0.11 },
            },
            boosterWallet: { balance: { type: "BOOSTER", amount: 2_500_000_000, amountLeft: 1_200_000_000 }, monthlyChargeLimit: { priceInCents: 1000, currency: "USD" } },
          }),
    );
  });
  await new Promise((resolve) => usageStub.listen(0, "127.0.0.1", resolve));
  const usageScratch = path.join(scratch, "usage");
  const credentialFile = path.join(usageScratch, "kimi-home", "credentials", "kimi-code.json");
  const loginLog = path.join(usageScratch, "kimi-sessions", "logins.log");
  mkdirSync(path.dirname(credentialFile), { recursive: true });
  const usageServer = (settings = {}) =>
    connect({
      env: {
        ...standInEnvironment(usageScratch),
        // After the stand's own values, so that a test can also take the Codex stand-in away.
        ...settings,
        KIMI_CODE_BASE_URL: `http://127.0.0.1:${usageStub.address().port}/coding/v1`,
        FAKE_KIMI_CREDENTIAL: credentialFile,
      },
    });
  const hour = 3600_000;
  const credential = (token, expiresAt, refreshToken = "r") =>
    writeFileSync(
      credentialFile,
      JSON.stringify({ access_token: token, refresh_token: refreshToken, expires_at: Math.round(expiresAt / 1000), token_type: "Bearer", scope: "kimi-code" }),
    );
  // How many times the bridge has asked the CLI to renew the login so far.
  const logins = () => (existsSync(loginLog) ? readFileSync(loginLog, "utf8").split(/\r?\n/).filter(Boolean).length : 0);
  const usageClient = await usageServer();
  try {
    credential("fresh-token", Date.now() + hour);
    const fresh = await usageClient.call("codex_usage");
    check(
      "the kimi usage carries all four windows",
      fresh.data?.kimi?.available === true &&
        JSON.stringify(fresh.data.kimi.windows.map((window) => window.id)) === '["fiveHour","weekly","monthTotal","monthCode"]' &&
        fresh.data.kimi.windows[0].usedPercent === 42,
      JSON.stringify(fresh.data?.kimi),
    );
    check("the kimi usage names the wallet", fresh.data.kimi.extraUsage?.amountLeft === 1_200_000_000, JSON.stringify(fresh.data.kimi.extraUsage));
    check("the kimi usage is in the text", fresh.text.includes("Kimi Code plan:") && fresh.text.includes("5-hour window: 42% used"), fresh.text.slice(-300));
    check("a fresh kimi token is used as it is", logins() === 0, String(logins()));

    credential("stale-token", Date.now() - hour);
    const stale = await usageClient.call("codex_usage");
    check(
      "an expired kimi token is renewed through kimi login",
      stale.data?.kimi?.available === true && logins() === 1 && JSON.parse(readFileSync(credentialFile, "utf8")).access_token === "renewed-token",
      JSON.stringify(stale.data?.kimi),
    );

    credential("refused-token", Date.now() + hour);
    const refusedOnce = await usageClient.call("codex_usage");
    check(
      "a kimi token refused before its expiry is renewed once",
      refusedOnce.data?.kimi?.available === true && logins() === 2,
      JSON.stringify(refusedOnce.data?.kimi),
    );

    credential("refused-token", Date.now() + hour, "");
    const refused = await usageClient.call("codex_usage");
    check(
      "a refused kimi token with no refresh token is named",
      refused.data?.kimi?.available === false && refused.data.kimi.reason === "rejected" && refused.data.kimi.error.includes("refused") && logins() === 2,
      JSON.stringify(refused.data?.kimi),
    );

    writeFileSync(credentialFile, "{}");
    const empty = await usageClient.call("codex_usage");
    check(
      "no stored login is explained, without a login attempt",
      empty.data?.kimi?.available === false && empty.data.kimi.reason === "no-login" && empty.data.kimi.error.includes("kimi login") && logins() === 2,
      JSON.stringify(empty.data?.kimi),
    );

    // What the CLI leaves when it revokes a login: both tokens empty. A login attempt here would open a browser.
    writeFileSync(credentialFile, JSON.stringify({ access_token: "", refresh_token: "", expires_at: 0 }));
    const revoked = await usageClient.call("codex_usage");
    check(
      "a revoked kimi login never starts the browser flow",
      revoked.data?.kimi?.available === false && revoked.data.kimi.reason === "no-login" && logins() === 2,
      JSON.stringify(revoked.data?.kimi),
    );

    credential("expired-token", Date.now() - hour, "");
    const unrenewable = await usageClient.call("codex_usage");
    check(
      "an expired kimi token with no refresh token is named",
      unrenewable.data?.kimi?.available === false &&
        unrenewable.data.kimi.reason === "no-login" &&
        unrenewable.data.kimi.error.includes("cannot be renewed") &&
        logins() === 2,
      JSON.stringify(unrenewable.data?.kimi),
    );

    credential("broken-token", Date.now() + hour);
    const broken = await usageClient.call("codex_usage");
    check(
      "a failing usage endpoint is named with its status",
      broken.data?.kimi?.available === false && broken.data.kimi.reason === "http" && broken.data.kimi.status === 500,
      JSON.stringify(broken.data?.kimi),
    );

    // A machine with Kimi alone: no Codex CLI, and still the Kimi quota — and still Kimi jobs.
    credential("fresh-token", Date.now() + hour);
    const kimiOnly = await usageServer({ AGENT_BRIDGE_CODEX: path.join(usageScratch, "no-such-codex.exe") });
    try {
      const only = await kimiOnly.call("codex_usage");
      check(
        "without Codex CLI the kimi quota is still read",
        only.data?.kimi?.available === true &&
          !only.isError &&
          only.text.includes("Usage windows are not available") &&
          only.text.includes("Kimi Code plan:"),
        `${only.isError} ${JSON.stringify(only.data).slice(0, 200)}`,
      );
      const onlyStatus = await kimiOnly.call("codex_status");
      const onlyJob = await kimiOnly.call("kimi_plan", { objective: "план без Codex CLI", cwd: work, wait_ms: 30000 });
      check(
        "without Codex CLI kimi still plans",
        onlyStatus.data?.found === false && onlyJob.data?.job?.status === "completed" && onlyJob.data.job.provider === "kimi",
        JSON.stringify({
          status: onlyStatus.data?.found,
          job: onlyJob.data?.job?.status,
          error: onlyJob.data?.job?.error,
          text: onlyJob.isError ? onlyJob.text : "",
        }),
      );
    } finally {
      kimiOnly.close();
      await kimiOnly.exited;
    }

    // The renewals that do not succeed: the CLI refuses, or falls into the device-code flow and is stopped.
    for (const [mode, reason, expected] of [
      ["fail", "failed", "Token refresh unauthorized"],
      ["device", "browser", "login page"],
    ]) {
      credential("stale-token", Date.now() - hour);
      const client = await usageServer({ FAKE_KIMI_LOGIN: mode });
      const started = Date.now();
      let answer;
      try {
        answer = await client.call("codex_usage");
      } finally {
        client.close();
        await client.exited;
      }
      check(
        `a kimi login that ends in ${mode} is named`,
        answer.data?.kimi?.available === false && answer.data.kimi.reason === reason && answer.data.kimi.error.includes(expected) && Date.now() - started < 15_000,
        `${Date.now() - started} ms: ${JSON.stringify(answer.data?.kimi)}`,
      );
    }
  } finally {
    usageClient.close();
    await usageClient.exited;
    usageStub.close();
  }

  console.log("two agents in parallel");
  const duo = await connect({ env: { ...standInEnvironment(path.join(scratch, "duo")), AGENT_BRIDGE_MAX_CONCURRENT: "2" } });
  const codexSlow = await duo.call("codex_plan", { objective: "FAKE:slow долгий план Codex", cwd: work, wait_ms: 0 });
  const kimiSlow = await duo.call("kimi_plan", { objective: "FAKE:slow долгий план Kimi", cwd: work, wait_ms: 0 });
  await new Promise((resolve) => setTimeout(resolve, 3200));
  const duoList = await duo.call("codex_job", { wait_ms: 0 });
  const running = duoList.data.jobs.filter((job) => job.status === "running");
  check(
    "two providers run side by side",
    running.length === 2 && new Set(running.map((job) => job.provider)).size === 2,
    JSON.stringify(duoList.data.jobs.map((job) => [job.provider, job.status])),
  );
  const stoppedDuo = [
    await duo.call("codex_job", { job_id: jobIdOf(codexSlow.text), action: "cancel", wait_ms: 10000 }),
    await duo.call("codex_job", { job_id: jobIdOf(kimiSlow.text), action: "cancel", wait_ms: 10000 }),
  ];
  check("both stopped jobs say so", stoppedDuo.every((stopped) => stopped.data?.job?.status === "cancelled"));
  duo.close();
  await duo.exited;
} catch (error) {
  failed += 1;
  console.log(`  FAIL  the scenario broke off: ${error.stack ?? error}`);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
if (!serving) await finish(failed ? 1 : 0);

// --- The stand-in host: speaks to the page the way ZCode's host does ------------------------------------------
const page = readFileSync(path.join(plugin, "ui", "panel.html"), "utf8");
const hostPage = readFileSync(path.join(plugin, "tests", "panel-host.html"), "utf8");
// The policy ZCode puts on a plugin page: scripts and styles from the page itself, and no network at all.
const policy =
  "default-src 'none'; script-src 'self' 'unsafe-inline' 'blob:' 'data:'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; " +
  "frame-src 'none'; base-uri 'self'; worker-src 'self' blob:; object-src 'none'; form-action 'none'";
const permissions = "camera=(), microphone=(), geolocation=(), clipboard-write=(self)";
const calls = new Map();

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`);
  if (url.pathname === "/panel.html") {
    const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
    // ZCode writes the current theme into the page before the first script runs.
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `${policy}; frame-ancestors 'self'`,
      "permissions-policy": permissions,
      "cache-control": "no-store",
    });
    response.end(page.replace("<html lang=", `<html data-theme="${theme}" lang=`));
  } else if (url.pathname === "/call" && request.method === "POST") {
    const { name, arguments: args } = JSON.parse(await new Promise((resolve) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => resolve(body));
    }));
    calls.set(name, (calls.get(name) ?? 0) + 1);
    const answer = await client.request("tools/call", { name, arguments: args }).then(
      (result) => ({ result }),
      (error) => ({ error: { code: -32603, message: error.message } }),
    );
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  } else if (url.pathname === "/stats") {
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(Object.fromEntries(calls)));
  } else if (url.pathname === "/close") {
    response.end("closed");
    setTimeout(() => {
      server.close();
      void finish(0);
    }, 200);
    return;
  } else {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(hostPage);
  }
});

const scratchRepo = createRepository(scratch);
// Something for the panel to watch: one job running and one waiting behind it.
await call("codex_plan", { objective: "FAKE:slow первый долгий план — проверить живое обновление", cwd: mkdtempSync(path.join(scratch, "watch-")), wait_ms: 0 });
await call("codex_review", { cwd: scratchRepo, scope: "uncommitted", wait_ms: 0 });
server.listen(port, "127.0.0.1", () => {
  console.log(`the page is served at http://127.0.0.1:${port}/  (?theme=dark&width=360&locale=en-US; /stats counts the tool calls; /close stops)`);
});
