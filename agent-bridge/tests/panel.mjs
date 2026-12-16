// Scenario for the session panel: the page is served as a resource, and status, usage and jobs come as data next
// to the text. Spends no quota: the bridge talks to the stand-in for Codex (tests/fake-codex.mjs).
// Usage: node tests/panel.mjs               check the data
//        node tests/panel.mjs --serve 4173  the same, then serve the page in a stand-in host for a browser
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

// The server stops its jobs on the way out; only then can its files go.
async function finish(code) {
  for (const closing of [client, second, duo].filter(Boolean)) {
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
  check("kimi is reported too", status.data?.providers?.kimi?.found === true && status.data.providers.kimi.models?.length === 4);
  check(
    "three default choices with sources",
    status.data?.defaults?.length === 3 &&
      status.data.defaults.every((choice) => choice.kind && choice.provider === "codex" && choice.model && choice.effort),
  );
  check("visible models only", status.data?.models?.length === 3 && status.data.models.every((model) => model.id !== "gpt-internal"));
  check(
    "the text still names the defaults",
    status.text.includes("Defaults, changeable in the session panel") && status.text.includes("Planning: provider codex"),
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
  check("all choices are reported with the models", defaultsListed.data?.defaults?.length === 3 && defaultsListed.data.models?.length === 3);
  const bare = defaultsListed.data.defaults.find((choice) => choice.kind === "plan");
  check("without a saved choice the codex config provides it", bare.model === "gpt-6.2-sol" && bare.modelSource === "Codex config" && bare.effortSource === "Codex config");
  const refusedModel = await call("codex_defaults", { kind: "plan", model: "gpt-nope" });
  check("an unknown model is refused with the account's list", refusedModel.isError && refusedModel.text.includes("gpt-6-luna"));
  const refusedEffort = await call("codex_defaults", { kind: "plan", model: "gpt-6-luna", effort: "xhigh" });
  check("an effort the model does not support is refused", refusedEffort.isError && refusedEffort.text.includes("low, medium, high"));
  const saved = await call("codex_defaults", { kind: "plan", model: "gpt-6-luna", effort: "low" });
  check("a saved choice is echoed with the panel as its source", !saved.isError && saved.data.defaults[0].model === "gpt-6-luna" && saved.data.defaults[0].modelSource === "bridge panel");
  const seen = await call("codex_status");
  const savedChoice = seen.data.defaults.find((choice) => choice.kind === "plan");
  check("status shows the saved choice and leaves other kinds alone", savedChoice.model === "gpt-6-luna" && savedChoice.modelSource === "bridge panel" && seen.data.defaults.find((choice) => choice.kind === "review").modelSource === "Codex config");
  check("the choice lives in the settings file of the bridge home", JSON.parse(readFileSync(path.join(scratch, "bridge-home", "settings.json"), "utf8")).plan.model === "gpt-6-luna");
  const pinned = await call("codex_defaults", { kind: "plan", model: null, effort: null });
  check("nulls pin the choice to codex itself", pinned.data.defaults[0].model === null && pinned.data.defaults[0].effort === null && pinned.data.defaults[0].modelSource === "bridge panel");
  const dropped = await call("codex_defaults", { kind: "plan", reset: true });
  const back = dropped.data.defaults[0];
  check("a reset returns the kind to the codex config", !dropped.isError && back.model === "gpt-6.2-sol" && back.modelSource === "Codex config" && back.effortSource === "Codex config");

  console.log("defaults beat the plugin settings");
  second = await connect({ env: standInEnvironment(path.join(scratch, "prio"), { AGENT_BRIDGE_PLAN_MODEL: "gpt-6.3-astra", AGENT_BRIDGE_PLAN_EFFORT: "high" }) });
  const fallback = await second.call("codex_defaults");
  check("the plugin settings are the fallback", fallback.data.defaults[0].model === "gpt-6.3-astra" && fallback.data.defaults[0].modelSource === "plugin settings" && fallback.data.defaults[0].effortSource === "plugin settings");
  await second.call("codex_defaults", { kind: "plan", model: "gpt-6.2-sol" });
  const beaten = await second.call("codex_defaults");
  check("a saved choice beats the plugin settings", beaten.data.defaults[0].model === "gpt-6.2-sol" && beaten.data.defaults[0].modelSource === "bridge panel" && beaten.data.defaults[0].effortSource === "plugin settings");
  const secondWork = mkdtempSync(path.join(scratch, "prio-work-"));
  const proving = await second.call("codex_plan", { objective: "проверка выбора по умолчанию", cwd: secondWork, wait_ms: 0 });
  let provingJob;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const { data } = await second.call("codex_job", { job_id: jobIdOf(proving.text), wait_ms: 1000 });
    provingJob = data.job;
    if (provingJob.status !== "queued" && provingJob.status !== "running") break;
  }
  check("a job runs with the saved model without naming it", provingJob?.status === "completed" && provingJob.model === "gpt-6.2-sol", JSON.stringify(provingJob?.model));
  const restored = await second.call("codex_defaults", { kind: "plan", reset: true });
  check("the reset hands the kind back to the plugin settings", restored.data.defaults[0].model === "gpt-6.3-astra" && restored.data.defaults[0].modelSource === "plugin settings");
  // Nothing is saved for the model any more, so an effort is checked against the plugin setting's model, not the codex config's.
  const savedEffort = await second.call("codex_defaults", { kind: "plan", effort: "ultra" });
  check("an effort is checked against the model the job would run with", !savedEffort.isError && savedEffort.data.defaults[0].effort === "ultra", savedEffort.text);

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
  // A default model of the other provider is dropped with a note; an explicit one stays a refusal.
  const foreignSaved = await call("codex_defaults", { kind: "review", model: "gpt-6.2-sol" });
  const foreignIgnored = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], wait_ms: 30000 });
  check(
    "a foreign default model is ignored with a note",
    foreignSaved.data.defaults[0].modelSource === "bridge panel" &&
      foreignIgnored.data?.job?.status === "completed" &&
      (foreignIgnored.data.job.notes ?? []).join(" ").includes("is ignored for Kimi"),
    JSON.stringify({ error: foreignIgnored.data?.job?.error, notes: foreignIgnored.data?.job?.notes }),
  );
  await call("codex_defaults", { kind: "review", reset: true });
  const foreignNamed = await call("kimi_review", { cwd: repo, scope: "files", paths: ["README.md"], model: "gpt-6.2-sol", wait_ms: 0 });
  check("a foreign model named explicitly is refused", foreignNamed.isError && foreignNamed.text.includes('provider "codex"'));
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

  const pinnedKimi = await call("codex_defaults", { kind: "plan", provider: "kimi" });
  check("a provider can be saved per kind", !pinnedKimi.isError && pinnedKimi.data.defaults[0].provider === "kimi" && pinnedKimi.data.defaults[0].providerSource === "bridge panel", pinnedKimi.text);
  const clash = await call("codex_defaults", { kind: "review", provider: "kimi", model: "gpt-6.2-sol" });
  check("a saved model must fit the provider", clash.isError && clash.text.includes("is not available to Kimi"), clash.text);
  const routed = await call("codex_plan", { objective: "маршрут по умолчанию", cwd: work, wait_ms: 30000 });
  check("codex_plan follows the saved provider", routed.data?.job?.status === "completed" && routed.data.job.provider === "kimi", JSON.stringify(routed.data?.job?.provider));
  const restoredProvider = await call("codex_defaults", { kind: "plan", reset: true });
  check("a reset hands the kind back to codex", restoredProvider.data.defaults[0].provider === "codex" && restoredProvider.data.defaults[0].providerSource === null);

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
