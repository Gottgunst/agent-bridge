// Scenario for the page of the session panel, run under Node with a small model of the DOM (tests/dom.mjs). The page
// talks to a stand-in host that answers the handshake and relays tool calls to the real bridge server, which in turn
// talks to the stand-in for Codex. Spends no quota. Usage: node tests/panel-page.mjs
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { connect } from "./client.mjs";
import { Document, Events, inlineScript } from "./dom.mjs";
import { pluginRoot, standInEnvironment } from "./stand.mjs";

const page = readFileSync(path.join(pluginRoot, "ui", "panel.html"), "utf8");
const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-bridge-page-"));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const thin = (text) => text.replace(/\s+/g, " ");
const jobId = (result) => /job (cb-\d+-[0-9a-f]+)/.exec(result.text)[1];

let failed = 0;
function check(name, condition, detail = "") {
  if (condition) console.log(`  ok    ${name}`);
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function waitFor(condition, label, timeout = 8000) {
  const until = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`gave up waiting for ${label}`);
    await pause(20);
  }
}

// What ZCode sends about itself; only the theme differs between the two contexts of this scenario.
const context = (theme, locale) => ({
  theme,
  locale,
  displayMode: "fullscreen",
  availableDisplayModes: ["fullscreen"],
  containerDimensions: { width: 420, maxHeight: 1200 },
  safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  platform: "desktop",
  userAgent: "zcode",
  timeZone: "UTC",
  deviceCapabilities: { hover: true, touch: false },
  styles: { variables: { "--color-background": theme === "dark" ? "#1c1c1f" : "#ffffff", "--font-text-md-size": "14px" } },
});

/** One panel page inside a stand-in host. `embedded` false opens it the way it opens from disk, without a host. */
function openPage(client, { answers = true, failing = "", embedded = true, slowStatus = 0, canned = {} } = {}) {
  const document = new Document(page);
  const host = {
    log: [],
    timers: [],
    intervals: [],
    reloads: 0,
    copied: null,
    context: context("light", "ru-RU"),
    // Fires the page's own one-shot timers, such as the one that returns a button's label.
    fire() {
      host.timers.splice(0).forEach((timer) => timer.callback());
    },
    stop() {
      host.intervals.forEach((id) => clearInterval(id));
    },
  };
  // The window takes the place of the page's global object; it listens for the host's messages like a real one.
  const window = Object.assign(new Events(), {
    document,
    navigator: { language: "ru-RU", clipboard: { writeText: async (text) => void (host.copied = text) } },
    location: { reload: () => void (host.reloads += 1) },
    CSS: { escape: (value) => value },
    console,
    // One-shot timers are kept for the scenario to fire; the second hand runs as it does in a browser.
    setTimeout: (callback, ms) => {
      host.timers.push({ callback, ms });
      return host.timers.length;
    },
    clearTimeout: (id) => void (host.timers[id - 1] = { callback: () => {}, ms: 0 }),
    setInterval: (callback) => {
      const id = setInterval(callback, 1000);
      host.intervals.push(id);
      return id;
    },
    clearInterval,
  });
  window.window = window;
  window.parent = embedded ? host : window;
  // Messages travel asynchronously, the way postMessage does.
  const notify = (message) =>
    setTimeout(() => window.dispatchEvent({ type: "message", data: message, source: host }), 0);
  host.postMessage = (message) => {
    host.log.push(message);
    if (message.id === undefined) {
      // A notification: the handshake ends with one, and the host answers with the full context.
      if (message.method === "ui/notifications/initialized") {
        notify({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: host.context });
      }
      return;
    }
    if (message.method === "ui/initialize") {
      // A host that does not answer says nothing at all.
      if (answers) {
        notify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            hostInfo: { name: "zcode", version: "stand-in" },
            hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: { listChanged: true }, logging: {} },
            hostContext: host.context,
          },
        });
      }
    } else if (message.method === "tools/call") {
      const { name, arguments: args } = message.params;
      const relay = () =>
        client.request("tools/call", { name, arguments: args }).then(
          (result) => notify({ jsonrpc: "2.0", id: message.id, result }),
          (error) => notify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error.message } }),
        );
      // A canned answer stands in for a reading the stand cannot produce, such as a logged-in Kimi plan.
      if (canned[name]) {
        notify({ jsonrpc: "2.0", id: message.id, result: canned[name] });
      } else if (name === failing) {
        notify({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `Usage windows are not available: ${name} was asked to fail` }], isError: true },
        });
      } else if (name === "codex_status" && slowStatus) {
        // The reading crawls, so that a save can land while it is on its way.
        setTimeout(relay, slowStatus);
      } else {
        relay();
      }
    } else {
      notify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  };
  vm.createContext(window);
  vm.runInContext(inlineScript(page), window, { filename: "panel-inline.js" });
  return { document, host, window, notify };
}

// --- Reading what the page built ------------------------------------------------------------------------------

const text = (node) => (node ? thin(node.textContent) : "<missing>");
const byId = (opened, id) => opened.document.getElementById(id);
const card = (opened, id) => opened.document.querySelector(`article[data-id="${id}"]`);
const button = (node, action) => node.querySelector(`button[data-act="${action}"]`);
const click = (node) => node.dispatchEvent({ type: "click" });
const calls = (opened, name) =>
  opened.host.log.filter((message) => message.method === "tools/call" && (!name || message.params.name === name));
const asksFor = (opened, id) =>
  calls(opened, "codex_job").filter((message) => message.params.arguments.job_id === id).length;
// Every part of the first reading has arrived.
const loaded = (opened) =>
  ["status", "quota", "kimi-quota", "defaults", "jobs"].every((id) => !/Загрузка|Loading/.test(text(byId(opened, id))));
const resultShown = (opened, id, expected) =>
  Boolean(card(opened, id)?.querySelector("pre.result")) && expected.test(text(card(opened, id).querySelector("pre.result")));

// --- The bridge, with jobs of every state ----------------------------------------------------------------------

// Review comes from the plugin settings; execution inherits an effort its model does not support.
const settings = { AGENT_BRIDGE_REVIEW_MODEL: "gpt-6-luna", AGENT_BRIDGE_REVIEW_EFFORT: "low", AGENT_BRIDGE_RUN_EFFORT: "ultra" };
const client = await connect({ env: standInEnvironment(scratch, settings) });
const call = (name, args) => client.call(name, args);
const servers = [client];
const pages = [];
try {
  const work = mkdtempSync(path.join(scratch, "work-"));
  const plan = await call("codex_plan", { objective: "Спроектировать панель моста", cwd: work, model: "gpt-6.3-astra", effort: "high", wait_ms: 30000 });
  const failing = await call("codex_plan", { objective: "FAKE:fail задание, которое сломается", cwd: work, wait_ms: 30000 });
  const running = await call("codex_plan", { objective: "FAKE:slow задание, которое выполняется", cwd: work, wait_ms: 0 });
  const queued = await call("codex_review", { cwd: work, scope: "files", paths: ["server/tools.mjs"], wait_ms: 0 });
  const ids = { plan: plan.data.job.id, failing: failing.data.job.id, running: jobId(running), queued: jobId(queued) };
  // Codex is given a moment to start its first command, so that the page has an activity to show from the start.
  for (let attempt = 0; ; attempt += 1) {
    const { data } = await call("codex_job", { wait_ms: 0 });
    if (data.jobs.find((job) => job.id === ids.running).activity || attempt > 50) break;
    await pause(200);
  }

  console.log("handshake");
  const opened = openPage(client);
  pages.push(opened);
  const { document, host } = opened;
  check("nothing is shown before the handshake beyond a notice", byId(opened, "content").hidden && !byId(opened, "notice").hidden && /Подключение к ZCode/.test(text(byId(opened, "notice"))));
  const [first] = host.log;
  check("the page asks the host to start", first.method === "ui/initialize" && first.params.protocolVersion === "2026-01-26");
  check("it names itself", first.params.appInfo.name === "agent-bridge-panel" && /^\d+\.\d+\.\d+$/.test(first.params.appInfo.version));
  await waitFor(() => host.log[1], "the ready notice");
  check("then it reports itself ready", host.log[1].method === "ui/notifications/initialized" && host.log[1].id === undefined);
  await waitFor(() => loaded(opened), "the first reading");

  console.log("after the first reading");
  const root = document.documentElement;
  check("language and theme come from the host", root.lang === "ru" && root.dataset.theme === "light");
  check("the host's design variables are applied", root.classList.contains("host") && root.style.values.get("--color-background") === "#ffffff");
  check("the notice makes way for the content", byId(opened, "notice").hidden && !byId(opened, "content").hidden);
  check("status line", /Codex CLI.*Logged in using ChatGPT/.test(text(byId(opened, "status"))), text(byId(opened, "status")));
  const statusStrips = byId(opened, "status").querySelectorAll(".strip");
  check(
    "Codex CLI and Kimi CLI have separate status strips",
    statusStrips.length === 2 && statusStrips.every((strip) => strip.querySelectorAll(".dot").length === 1) &&
      /^Codex CLI/.test(text(statusStrips[0])) && /^Kimi CLI/.test(text(statusStrips[1])),
    text(byId(opened, "status")),
  );
  const quota = text(byId(opened, "quota"));
  check("both windows with their percentages", /17%/.test(quota) && /свободно 83%/.test(quota) && /5 часов/.test(quota) && /Неделя.*3%/.test(quota), quota);
  // The five-hour window resets today or tomorrow, depending on the hour the scenario runs; the week one names its weekday.
  check(
    "countdown and reset time",
    /сброс через 3 ч \d\d м\s*в (?:[а-я]{2}, )?\d\d:\d\d/.test(quota) && /сброс через 4 д 5 ч\s*в [а-я]{2}, \d\d:\d\d/.test(quota),
    quota,
  );
  check("credits", /Кредиты сброса: 2/.test(quota) && /Покупные кредиты: 1\s250/.test(quota), quota);
  check("token statistics", /Токены: сегодня 84\s320 · за 7 дней 278\s136\s312/.test(quota) && /всего 3,4 млрд · рекорд дня 260 млн/.test(quota), quota);
  // Each agent has a card of its own: nothing of Kimi is in the Codex one, and nothing of Codex in the Kimi one.
  const kimiQuota = text(byId(opened, "kimi-quota"));
  const codexCard = byId(opened, "quota").closest("section.card");
  const kimiCard = byId(opened, "kimi-quota").closest("section.card");
  check(
    "each agent's quota is a card of its own",
    codexCard !== kimiCard && text(codexCard.querySelector(".card-title")) === "Квота Codex" &&
      text(kimiCard.querySelector(".card-title")) === "Квота Kimi" &&
      !/kimi/i.test(quota) && !/Неделя|Токены/.test(kimiQuota) && /kimi login/.test(kimiQuota),
    `${quota.slice(-80)} | ${kimiQuota}`,
  );
  const rows = byId(opened, "defaults").querySelectorAll(".choice");
  const selectOf = (kind, provider, field) =>
    byId(opened, "defaults")
      .querySelectorAll("select")
      .find((select) => select.dataset.kind === kind && select.dataset.provider === provider && select.dataset.field === field);
  const valuesOf = (select) => select.options.map((option) => option.value).join(",");
  const routeOf = (kind, provider) =>
    byId(opened, "defaults").querySelector(`button[data-act="route"][data-kind="${kind}"][data-provider="${provider}"]`);
  check(
    "two slot rows for every kind, each with a model list and an effort list",
    byId(opened, "defaults").querySelectorAll(".kind-block").length === 3 &&
      rows.length === 6 &&
      byId(opened, "defaults").querySelectorAll("select").length === 12,
  );
  check(
    "both selects stay inside each row's choice value",
    rows.every((row) => {
      const value = row.querySelector(".choice-value");
      return Boolean(value) && ["model", "effort"].every((field) => value.querySelector(`select[data-field="${field}"]`));
    }),
  );
  // The small DOM has no layout engine, so read the tracks from the stylesheet.
  const choiceStyle = /\.choice-value\s*\{([^}]*)\}/.exec(page)?.[1] ?? "";
  const tracks = /grid-template-columns:\s*([^;}]+)/.exec(choiceStyle)?.[1].trim() ?? "";
  check(
    "the choice grid reserves three columns even without a reset button",
    /display:\s*grid\s*;/.test(choiceStyle) && /^minmax\(\S+,\s*3fr\)\s+minmax\(\S+,\s*2fr\)\s+\S+$/.test(tracks),
    choiceStyle,
  );
  check("the routing toggles start on codex", ["plan", "review", "run"].every((kind) => routeOf(kind, "codex").classList.contains("route-active")));
  check(
    "the plan rows hold both configs' choices",
    selectOf("plan", "codex", "model").value === "gpt-6.2-sol" && selectOf("plan", "codex", "effort").value === "medium" &&
      selectOf("plan", "kimi", "model").value === "kimi-code/kimi-for-coding",
    text(byId(opened, "defaults")),
  );
  check("the review codex row holds the plugin settings' choice", selectOf("review", "codex", "model").value === "gpt-6-luna" && selectOf("review", "codex", "effort").value === "low");
  check(
    "each row lists its own provider's models",
    valuesOf(selectOf("plan", "codex", "model")) === ",gpt-6.3-astra,gpt-6.2-sol,gpt-6-luna" &&
      valuesOf(selectOf("plan", "kimi", "model")).includes(
        "kimi-code/kimi-for-coding,kimi-code/kimi-for-coding-highspeed,kimi-code/k3,kimi-code/k3-256k,kimi-code/k3.1-pro,kimi-code/k3.1-pro-highspeed",
      ),
  );
  // The Kimi CLI names its models in its picker: the panel shows those names and keeps the alias for the tooltip.
  const labelsOf = (select) => [...select.options].filter((option) => option.value).map((option) => option.textContent);
  const kimiSelect = selectOf("plan", "kimi", "model");
  check(
    "the kimi models carry the names the CLI shows, not their aliases",
    labelsOf(kimiSelect).join(",") ===
      "K2.8 Preview,K2.7 Code Highspeed,K3 (Retiring Dec 18),K3-256k (Retiring Dec 18)," +
        "K3.1 Pro,K3.1 Pro Highspeed 2x Usage Cost,Stand model" &&
      [...kimiSelect.options].find((option) => option.value === "kimi-code/kimi-for-coding").title ===
        "kimi-code/kimi-for-coding — 1,048,576 tokens of context." &&
      !/kimi-code\//.test(text(byId(opened, "defaults"))),
    `${labelsOf(kimiSelect).join(",")} | ${[...kimiSelect.options].map((option) => option.title).join(" | ")}`,
  );
  check("efforts follow the chosen model", valuesOf(selectOf("plan", "codex", "effort")) === ",low,medium,high,xhigh,max", valuesOf(selectOf("plan", "codex", "effort")));
  check(
    "an unsupported effort stays visible and is called out",
    /ultra/.test(valuesOf(selectOf("run", "codex", "effort"))) && /does not support this effort/.test(text(byId(opened, "defaults"))),
    text(byId(opened, "defaults")),
  );
  check(
    "the sources are named per row",
    /модель и усилие — из конфига Codex/.test(text(rows[0])) && /модель и усилие — из конфига Kimi/.test(text(rows[1])) &&
      valuesOf(selectOf("plan", "kimi", "effort")) === ",low,high,max",
    `${text(rows[0])} | ${text(rows[1])}`,
  );
  check("no reset while nothing is saved", !byId(opened, "defaults").querySelector('button[data-act="reset"]'));
  check(
    "the hint explains saving and resetting",
    /сохраняется для плагина/.test(text(byId(opened, "defaults"))) && /Settings → Plugins → Agent Bridge/.test(text(byId(opened, "defaults"))),
    text(byId(opened, "defaults")),
  );

  console.log("changing the defaults");
  const saves = () => calls(opened, "codex_defaults").length;
  const savesBefore = saves();
  const planModel = selectOf("plan", "codex", "model");
  planModel.value = "gpt-6-luna";
  planModel.dispatchEvent({ type: "change" });
  check(
    "a changed dropdown saves at once",
    saves() === savesBefore + 1 && host.log.at(-1).params.arguments.kind === "plan" && host.log.at(-1).params.arguments.provider === "codex" &&
      host.log.at(-1).params.arguments.model === "gpt-6-luna",
  );
  await waitFor(() => /из панели моста/.test(text(byId(opened, "defaults"))), "the saved row");
  check(
    "the saved row names the panel and offers a reset",
    /gpt-6-luna/.test(text(byId(opened, "defaults"))) && byId(opened, "defaults").querySelectorAll('button[data-act="reset"]').length === 1,
    text(byId(opened, "defaults")),
  );
  const reset = byId(opened, "defaults").querySelector('button[data-act="reset"][data-kind="plan"][data-provider="codex"]');
  check(
    "the reset shows only a cross and uses its tooltip as its accessible name",
    reset?.textContent === "×" && reset.title.trim() && reset.getAttribute("aria-label") === reset.title,
  );
  // The save answers with its own kind alone; the other two kinds must keep their rows.
  check(
    "a save keeps the other kinds on screen",
    byId(opened, "defaults").querySelectorAll(".kind-block").length === 3 && byId(opened, "defaults").querySelectorAll("select").length === 12,
    `${byId(opened, "defaults").querySelectorAll("select").length} selects`,
  );
  click(byId(opened, "defaults").querySelector('button[data-act="reset"]'));
  await waitFor(() => /модель и усилие — из конфига Codex/.test(text(byId(opened, "defaults"))), "the reset row");
  check(
    "a reset returns the row and removes the button",
    selectOf("plan", "codex", "model").value === "gpt-6.2-sol" && !byId(opened, "defaults").querySelector('button[data-act="reset"]'),
    text(byId(opened, "defaults")),
  );

  console.log("routing a kind to kimi");
  const savesBeforeRouting = saves();
  click(routeOf("plan", "kimi"));
  check(
    "the routing toggle saves at once",
    saves() === savesBeforeRouting + 1 && host.log.at(-1).params.arguments.kind === "plan" && host.log.at(-1).params.arguments.default_provider === "kimi",
  );
  await waitFor(() => routeOf("plan", "kimi").classList.contains("route-active"), "the kimi route turns active");
  check("the kimi row stays visible with its own models", valuesOf(selectOf("plan", "kimi", "model")).includes("kimi-code/kimi-for-coding"));
  click(routeOf("plan", "codex"));
  await waitFor(() => routeOf("plan", "codex").classList.contains("route-active"), "the codex route turns back");

  console.log("a save against a slow status");
  const racing = openPage(client, { slowStatus: 250 });
  pages.push(racing);
  await waitFor(() => loaded(racing), "the readings of the racing page");
  click(byId(racing, "refresh"));
  const raceSelect = racing.document
    .querySelectorAll("select")
    .find((select) => select.dataset.kind === "plan" && select.dataset.field === "model");
  raceSelect.value = "gpt-6-luna";
  // The save lands while the status reading from the refresh is still on its way with the old defaults.
  raceSelect.dispatchEvent({ type: "change" });
  await waitFor(() => /из панели моста/.test(text(byId(racing, "defaults"))), "the saved row of the racing page");
  await pause(400);
  check(
    "a status that started before the save does not undo it",
    /из панели моста/.test(text(byId(racing, "defaults"))),
    text(byId(racing, "defaults")),
  );
  click(byId(racing, "defaults").querySelector('button[data-act="reset"]'));
  await waitFor(() => /из конфига Codex/.test(text(byId(racing, "defaults"))), "the reset of the racing page");

  const cards = byId(opened, "jobs").querySelectorAll("article.job");
  check(
    "a card for each job, newest first",
    cards.map((node) => node.dataset.id).join() === [ids.queued, ids.running, ids.failing, ids.plan].join(),
    cards.map((node) => node.dataset.id).join(),
  );
  const live = card(opened, ids.running);
  check(
    "a running job spins, shows its activity and offers to stop",
    Boolean(live.querySelector(".spinner")) && /выполняется/.test(text(live)) && /rg -n "quota" server/.test(text(live)) && text(button(live, "stop")) === "Остановить",
    text(live),
  );
  const waiting = card(opened, ids.queued);
  check("a queued job says so and can be stopped too", /в очереди/.test(text(waiting)) && Boolean(button(waiting, "stop")) && !waiting.querySelector(".spinner"), text(waiting));
  const broken = card(opened, ids.failing);
  check("a failed job shows its reason", /ошибка.*overloaded/.test(text(broken)) && text(button(broken, "toggle")) === "Подробности", text(broken));
  const done = card(opened, ids.plan);
  check(
    "a finished job shows tokens, commands and quota",
    /готово/.test(text(done)) && /88\s213.*кэш 62%/.test(text(done)) && /3 команды/.test(text(done)) && text(button(done, "toggle")) === "Результат",
    text(done),
  );
  check("a finished job has no stop button, and no result until asked", !button(done, "stop") && !document.querySelector("pre.result"));

  console.log("timers and polling");
  const liveCard = () => card(opened, ids.running);
  const started = text(liveCard().querySelector('[data-live="elapsed"]'));
  // The first command adds a line to the card, so it is rebuilt once there; from then on it is only patched.
  await waitFor(() => /Get-Content server\/panel\.mjs/.test(text(liveCard())), "the next command", 9000);
  check("the activity follows the job", /1 команда/.test(text(liveCard())), text(liveCard()));
  check("the elapsed time moves", text(liveCard().querySelector('[data-live="elapsed"]')) !== started, `${started} → ${text(liveCard().querySelector('[data-live="elapsed"]'))}`);
  const steady = liveCard();
  const steadyReads = calls(opened, "codex_job").length;
  await waitFor(() => calls(opened, "codex_job").length > steadyReads, "the next reading");
  await pause(150);
  check("a running job is followed every two seconds, and nothing else is read", calls(opened, "codex_job").length === steadyReads + 1 && calls(opened, "codex_status").length === 1 && calls(opened, "codex_usage").length === 1);
  check("cards are updated in place, not rebuilt", liveCard() === steady && card(opened, ids.plan) === done);
  document.hidden = true;
  const beforeHiding = calls(opened).length;
  await pause(2600);
  check("a hidden panel reads nothing", calls(opened).length === beforeHiding);
  document.hidden = false;

  console.log("actions");
  const copyButton = () => button(card(opened, ids.plan), "copy");
  click(button(liveCard(), "stop"));
  const stopping = liveCard();
  check("the stop button says it is stopping", stopping.querySelector('[data-act="stop"]').disabled && text(stopping.querySelector('[data-act="stop"]')) === "Останавливаю…");
  await waitFor(() => /остановлено/.test(text(byId(opened, "jobs"))), "the stopped job");
  await pause(200);
  const stopped = liveCard();
  check("the stopped job is shown as stopped", /остановлено/.test(text(stopped)) && !button(stopped, "stop") && text(button(stopped, "toggle")) === "Подробности", text(stopped));
  check("the next job took its turn", Boolean(card(opened, ids.queued).querySelector(".spinner")), text(card(opened, ids.queued)));

  const asked = asksFor(opened, ids.plan);
  click(button(card(opened, ids.plan), "toggle"));
  check("the result is asked for by job id, without waiting", asksFor(opened, ids.plan) === asked + 1 && host.log.at(-1).params.arguments.wait_ms === 0);
  await waitFor(() => resultShown(opened, ids.plan, /^## План/), "the result");
  const result = card(opened, ids.plan).querySelector("pre.result");
  check("the result text is shown as text", !result.querySelector("b"), text(result).slice(0, 40));
  click(copyButton());
  await waitFor(() => text(copyButton()) === "Скопировано", "the copied label");
  check("copy puts the result on the clipboard", host.copied.startsWith("## План"));
  host.fire();
  check("the copy button recovers", text(copyButton()) === "Копировать");
  opened.window.navigator.clipboard = undefined;
  click(copyButton());
  await waitFor(() => /Не удалось скопировать/.test(text(copyButton())), "the failed copy");
  check("without a clipboard the button says so", /Не удалось скопировать/.test(text(copyButton())));
  host.fire();
  click(button(card(opened, ids.plan), "toggle"));
  check("the result folds away", !card(opened, ids.plan).querySelector("pre.result") && text(button(card(opened, ids.plan), "toggle")) === "Результат");

  click(button(card(opened, ids.failing), "toggle"));
  await waitFor(() => resultShown(opened, ids.failing, /overloaded/), "the failure details");
  check("the details of a failure are its error", Boolean(card(opened, ids.failing).querySelector("pre.result-error")));

  console.log("the host changes");
  click(button(card(opened, ids.plan), "toggle"));
  await waitFor(() => resultShown(opened, ids.plan, /^## План/), "the result again");
  opened.notify({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: context("dark", "en-US") });
  await waitFor(() => document.documentElement.dataset.theme === "dark", "the new theme");
  check("a theme change is followed", document.documentElement.style.values.get("--color-background") === "#1c1c1f");
  await waitFor(() => text(byId(opened, "jobs-title")) === "Jobs of this session", "the new language");
  check(
    "a language change is followed",
    document.documentElement.lang === "en" && text(byId(opened, "quota-title")) === "Codex quota" &&
      text(byId(opened, "kimi-quota-title")) === "Kimi quota" && /5 hours/.test(text(byId(opened, "quota"))),
  );
  check("what was open stays open", resultShown(opened, ids.plan, /^## План/) && /3 commands/.test(text(card(opened, ids.plan))), text(card(opened, ids.plan)));
  opened.notify({ jsonrpc: "2.0", id: "ping-1", method: "ping" });
  await waitFor(() => host.log.some((message) => message.id === "ping-1"), "the ping answer");
  check("the host's ping is answered", JSON.stringify(host.log.find((message) => message.id === "ping-1")) === '{"jsonrpc":"2.0","id":"ping-1","result":{}}');
  opened.notify({ jsonrpc: "2.0", id: "request-9", method: "ui/request-display-mode", params: { mode: "fullscreen" } });
  await waitFor(() => host.log.some((message) => message.id === "request-9"), "the refusal");
  check("a request the page cannot serve is refused", host.log.find((message) => message.id === "request-9").error?.code === -32601);
  const counts = () => [calls(opened, "codex_status").length, calls(opened, "codex_usage").length, calls(opened, "codex_job").length];
  const beforeRefresh = counts();
  click(byId(opened, "refresh"));
  await waitFor(() => counts().every((count, index) => count > beforeRefresh[index]), "the refresh");
  check("the refresh button reads everything again", counts().every((count, index) => count > beforeRefresh[index]), `${beforeRefresh} → ${counts()}`);

  console.log("other circumstances");
  const silent = openPage(client, { answers: false });
  pages.push(silent);
  await pause(60);
  check("a host that does not answer leaves the page waiting", /Подключение к ZCode/.test(text(byId(silent, "notice"))), text(byId(silent, "notice")));
  silent.host.timers.find((timer) => timer.ms === 8000).callback();
  await waitFor(() => byId(silent, "retry"), "the retry button");
  check("after eight seconds the page says so and offers a retry", /ZCode не ответил/.test(text(byId(silent, "notice"))), text(byId(silent, "notice")));
  click(byId(silent, "retry"));
  check("a retry reloads the page", silent.host.reloads === 1);

  const plain = openPage(client, { embedded: false });
  pages.push(plain);
  check("opened from disk, the page says where it works", /работает внутри ZCode/.test(text(byId(plain, "notice"))) && calls(plain).length === 0, text(byId(plain, "notice")));

  // The stand has no Kimi login: the quota says so in the panel's words rather than in the bridge's.
  const noKimi = openPage(client);
  pages.push(noKimi);
  await waitFor(() => /вход не выполнен/.test(text(byId(noKimi, "kimi-quota"))), "the note about the missing Kimi login");
  check(
    "the kimi quota says why it is unreadable, in the panel's words",
    /вход не выполнен — выполните kimi login/.test(text(byId(noKimi, "kimi-quota"))),
    text(byId(noKimi, "kimi-quota")).slice(-160),
  );
  const withKimi = openPage(client, {
    canned: {
      codex_usage: {
        content: [{ type: "text", text: "Usage windows are not available. Is Codex logged in with a ChatGPT account?\n\nKimi Code plan:" }],
        structuredContent: {
          // No ChatGPT plan here: the Kimi reading must not hang on it.
          available: false,
          error: "Usage windows are not available. Is Codex logged in with a ChatGPT account?",
          plan: null,
          tokens: null,
          tokenError: null,
          kimi: {
            available: true,
            reason: null,
            error: null,
            windows: [
              { id: "fiveHour", usedPercent: 12.5, resetsAt: Date.now() + 3600_000 },
              { id: "monthTotal", usedPercent: 40, resetsAt: null },
              { id: "monthCode", usedPercent: 22, resetsAt: null },
            ],
            extraUsage: { amountLeft: 1_200_000_000, currency: "USD" },
          },
        },
      },
    },
  });
  pages.push(withKimi);
  await waitFor(() => /5 часов/.test(text(byId(withKimi, "kimi-quota"))), "the kimi quota");
  const kimiText = text(byId(withKimi, "kimi-quota"));
  const withoutPlan = text(byId(withKimi, "quota"));
  check(
    "the kimi quota is drawn even without a ChatGPT plan",
    /Квота недоступна/.test(withoutPlan) && !/Месяц|Дополнительный/.test(withoutPlan) && /^5 часов\s*12[.,]5%/.test(kimiText) &&
      /Месяц \(всего\): 40%/.test(kimiText) && /Месяц \(кодинг\): 22%/.test(kimiText) && /Дополнительный объём: 12/.test(kimiText),
    `${withoutPlan.slice(0, 80)} | ${kimiText.slice(-240)}`,
  );

  // A Kimi effort saved elsewhere sits in its list with the panel as its source and offers a reset: it reaches
  // the job, so it is worth undoing.
  const savedKimi = openPage(client);
  pages.push(savedKimi);
  await waitFor(() => loaded(savedKimi), "the readings of the page with a saved kimi effort");
  const kimiRow = () => byId(savedKimi, "defaults").querySelector('.choice[data-kind="review"][data-provider="kimi"]');
  const kimiEffortOf = () => kimiRow().querySelector('select[data-field="effort"]');
  await call("codex_defaults", { kind: "review", provider: "kimi", model: "kimi-code/k3.1-pro", effort: "low" });
  click(byId(savedKimi, "refresh"));
  await waitFor(() => kimiRow().querySelector('button[data-act="reset"]'), "the reset of the kimi row with a saved effort");
  check(
    "a saved kimi effort sits in its list, with the panel as its source and a reset",
    kimiEffortOf().value === "low" && [...kimiEffortOf().options].map((option) => option.value).join(",") === ",low,high,max" &&
      /модель и усилие — из панели моста/.test(text(kimiRow())),
    text(kimiRow()),
  );
  click(kimiRow().querySelector('button[data-act="reset"]'));
  await waitFor(() => !kimiRow().querySelector('button[data-act="reset"]'), "the kimi row after its reset");
  check(
    "the reset hands the kimi effort back to the Kimi config",
    kimiEffortOf().value === "high" && /модель и усилие — из конфига Kimi/.test(text(kimiRow())),
    text(kimiRow()),
  );
  const kimiModelOf = () => kimiRow().querySelector('select[data-field="model"]');
  kimiModelOf().value = "";
  kimiModelOf().dispatchEvent({ type: "change" });
  await waitFor(() => kimiRow().querySelector('button[data-act="reset"]'), "the row with the CLI default model selected");
  check(
    "the CLI default model selection offers that model's efforts",
    kimiModelOf().value === "" && valuesOf(kimiEffortOf()) === ",low,high,max",
    text(kimiRow()),
  );
  click(kimiRow().querySelector('button[data-act="reset"]'));
  await waitFor(() => !kimiRow().querySelector('button[data-act="reset"]'), "the kimi row after resetting the CLI model selection");
  // The model left to the CLI is the one its config names: the Codex config says gpt-6.2-sol while the catalog
  // marks gpt-6.3-astra, and the list holds the efforts of the first.
  const codexReviewRow = () => byId(savedKimi, "defaults").querySelector('.choice[data-kind="review"][data-provider="codex"]');
  await call("codex_defaults", { kind: "review", provider: "codex", reset: true });
  await call("codex_defaults", { kind: "review", provider: "codex", model: null });
  click(byId(savedKimi, "refresh"));
  await waitFor(() => codexReviewRow().querySelector('button[data-act="reset"]'), "the codex row with the CLI default model selected");
  check(
    "the efforts of a CLI default model are those of the model the Codex config names",
    codexReviewRow().querySelector('select[data-field="model"]').value === "" &&
      valuesOf(codexReviewRow().querySelector('select[data-field="effort"]')) === ",low,medium,high,xhigh,max",
    text(codexReviewRow()),
  );
  click(codexReviewRow().querySelector('button[data-act="reset"]'));
  await waitFor(() => !codexReviewRow().querySelector('button[data-act="reset"]'), "the codex row after resetting the CLI model selection");

  const trouble = openPage(client, { failing: "codex_usage" });
  pages.push(trouble);
  await waitFor(() => loaded(trouble), "the readings of the page with a failing one");
  check(
    "a failed reading is named in both quotas, and the rest still shows",
    ["quota", "kimi-quota"].every((id) => /Квота недоступна: Usage windows are not available/.test(text(byId(trouble, id)))) &&
      byId(trouble, "jobs").children.length === 4,
    text(byId(trouble, "quota")).slice(0, 120),
  );

  const savingPage = openPage(client, { failing: "codex_defaults" });
  pages.push(savingPage);
  await waitFor(() => loaded(savingPage), "the readings of the page with failing saves");
  const brokenModel = savingPage.document.querySelectorAll("select").find((select) => select.dataset.field === "model");
  const kept = brokenModel.value;
  brokenModel.value = "gpt-6.3-astra";
  brokenModel.dispatchEvent({ type: "change" });
  await waitFor(() => /Не удалось сохранить/.test(text(byId(savingPage, "defaults"))), "the failed save");
  // The failed save redraws the card, so the value is read from the fresh dropdown, not from the detached one.
  const redone = savingPage.document.querySelectorAll("select").find((select) => select.dataset.field === "model");
  check(
    "a failed save is named and the dropdowns keep the true values",
    redone.value === kept && /модель и усилие — из конфига Codex/.test(text(byId(savingPage, "defaults"))),
    text(byId(savingPage, "defaults")),
  );

  const fresh = await connect({ env: standInEnvironment(path.join(scratch, "empty")) });
  servers.push(fresh);
  const empty = openPage(fresh);
  pages.push(empty);
  await waitFor(() => /заданий ещё не было/.test(text(byId(empty, "jobs"))), "the empty list");
  const list = byId(empty, "jobs");
  check(
    "without jobs the list explains how to get one",
    list.querySelectorAll("code").map(text).join(" ") ===
      "/codex-plan /codex-review /codex-run /kimi-plan /kimi-review /kimi-run",
    text(list),
  );

  const limitedServer = await connect({ env: { ...standInEnvironment(scratch), FAKE_CODEX_BLOCKED: "1", FAKE_CODEX_LOGGED_OUT: "1" } });
  servers.push(limitedServer);
  const limited = openPage(limitedServer);
  pages.push(limited);
  await waitFor(() => /Лимит плана достигнут/.test(text(byId(limited, "quota"))), "the blocked plan");
  check("a blocked plan is called out", /Лимит плана достигнут/.test(text(byId(limited, "quota"))));
  // The status probe now also asks the second CLI for its version, so it may land after the quota read.
  await waitFor(() => /вход не выполнен/.test(text(byId(limited, "status"))), "the missing login");
  check("and so is a missing login", /вход не выполнен/.test(text(byId(limited, "status"))) && Boolean(byId(limited, "status").querySelector(".strip-warn")), text(byId(limited, "status")));
} catch (error) {
  failed += 1;
  console.log(`  FAIL  the scenario broke off: ${error.stack ?? error}`);
} finally {
  pages.forEach((opened) => opened.host.stop());
  servers.forEach((server) => server.close());
  await Promise.all(servers.map((server) => server.exited));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    console.log(`the scratch directory stayed behind: ${error.message}`);
  }
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
