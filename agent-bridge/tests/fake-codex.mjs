// A stand-in for Codex CLI that answers the bridge with plausible data and spends no ChatGPT quota.
// The bridge takes the executable from AGENT_BRIDGE_CODEX, so the tests point it at node itself and load this
// file first through NODE_OPTIONS=--import. A node process started with Codex's arguments (login status,
// app-server, exec) then behaves like Codex; any other node process, the bridge server included, is left alone.
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const isMain = process.argv[1] === self;
// By the time this module runs node has turned its script argument into a full path, so the verb is its base name.
const argv = isMain
  ? process.argv.slice(2)
  : [path.basename(String(process.argv[1] ?? "")), ...process.argv.slice(2)];

// Node settles on its main script before an --import module runs, so the first process cannot do the work itself:
// it starts this file again as an ordinary script, with the same arguments and streams, and waits for it.
if (!isMain && ["login", "app-server", "exec"].includes(argv[0])) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const again = spawnSync(process.execPath, [self, ...argv], { stdio: "inherit", env, windowsHide: true });
  process.exit(again.status ?? 1);
}

if (isMain) await standIn(argv);

async function standIn(argv) {
  const out = (text) => process.stdout.write(`${text}\n`);
  const err = (text) => process.stderr.write(`${text}\n`);
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const now = () => Math.floor(Date.now() / 1000);

  // --- codex login status --------------------------------------------------------------------------------------

  if (argv[0] === "login") {
    if (process.env.FAKE_CODEX_LOGGED_OUT) {
      err("Not logged in");
      process.exitCode = 1;
    } else {
      out("Logged in using ChatGPT");
    }
    return;
  }

  // --- codex app-server: behind the model list and the plan usage -----------------------------------------------

  if (argv[0] === "app-server") {
    const efforts = (...levels) => levels.map((reasoningEffort) => ({ reasoningEffort }));
    const day = (offset, tokens) => {
      const date = new Date();
      date.setDate(date.getDate() - offset);
      return { startDate: date.toISOString().slice(0, 10), tokens };
    };
    const blocked = Boolean(process.env.FAKE_CODEX_BLOCKED);
    const answers = {
      "model/list": {
        data: [
          {
            id: "gpt-6.3-astra",
            displayName: "GPT-6.3 Astra",
            description: "The strongest model for planning and review.",
            isDefault: true,
            supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh", "ultra"),
          },
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2 Sol",
            description: "Fast on large repositories.",
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: efforts("low", "medium", "high", "xhigh", "max"),
          },
          {
            id: "gpt-6-luna",
            displayName: "GPT-6 Luna",
            description: "Small tasks at the lowest price.",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: efforts("low", "medium", "high"),
          },
          { id: "gpt-internal", hidden: true, supportedReasoningEfforts: efforts("medium") },
        ],
        nextCursor: null,
      },
      "account/rateLimits/read": {
        ordinaryUsageAllowed: !blocked,
        rateLimits: {
          limitId: "codex",
          primary: {
            usedPercent: Number(process.env.FAKE_CODEX_FIVE_HOUR ?? 17),
            windowDurationMins: 300,
            resetsAt: now() + 3 * 3600 + 41 * 60,
          },
          secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: now() + 4 * 86400 + 5 * 3600 },
          credits: { hasCredits: true, unlimited: false, balance: "1250" },
          spendControlReached: false,
          planType: "plus",
          rateLimitReachedType: blocked ? "codex_limits" : null,
        },
        rateLimitResetCredits: { availableCount: 2, credits: [] },
      },
      "account/usage/read": {
        summary: { lifetimeTokens: 3399524189, peakDailyTokens: 257565697 },
        dailyUsageBuckets: [day(0, 84320), day(1, 45668572), day(2, 108263420), day(4, 53120000), day(6, 71000000)],
      },
    };

    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.method === "initialize") out(JSON.stringify({ id: message.id, result: { userAgent: "fake-codex" } }));
        // A method the stand-in does not know, such as thread/read of a thread it never started, is an error.
        else if (message.id !== undefined && message.method) {
          out(
            JSON.stringify(
              answers[message.method]
                ? { id: message.id, result: answers[message.method] }
                : { id: message.id, error: { code: -32600, message: `fake codex cannot answer ${message.method}` } },
            ),
          );
        }
      }
    });
    return;
  }

  // --- codex exec: one turn, reported as JSON lines the way Codex does it -----------------------------------------

  const review = argv[1] === "review";
  // FAKE_CODEX_TAIL_LESS makes the final event arrive without its newline, as a terse or killed Codex may do.
  const tailLess = process.env.FAKE_CODEX_TAIL_LESS === "1";
  const finalEmit = (event) => process.stdout.write(tailLess ? JSON.stringify(event) : `${JSON.stringify(event)}\n`);
  const prompt = await new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
    });
    process.stdin.on("end", () => resolve(text));
  });
  const outputFile = option("-o");
  const directory = option("--cd");
  const emit = (event) => out(JSON.stringify(event));
  const say = (id, text, phase) => emit({ type: "item.completed", item: { id, type: "agent_message", text, phase } });
  const run = async (id, command, pause = 350) => {
    const item = { id, type: "command_execution", command: `powershell -Command "${command}"` };
    emit({ type: "item.started", item: { ...item, status: "in_progress" } });
    await sleep(pause);
    emit({ type: "item.completed", item: { ...item, exitCode: 0, status: "completed" } });
  };

  emit({ type: "thread.started", thread_id: `fake-${process.pid}-${now()}` });
  emit({ type: "turn.started" });
  await sleep(200);

  if (prompt.includes("FAKE:fail")) {
    await run("item_0", "git status --short");
    emit({ type: "turn.failed", error: { message: "The model is overloaded. Try again later." } });
    process.exitCode = 1;
    return;
  }
  if (prompt.includes("FAKE:sandbox")) {
    // The way Codex dies when the Windows sandbox cannot grant itself write access: a failed command,
    // the provisioning failure on stderr, and no final message.
    emit({
      type: "item.started",
      item: { id: "item_0", type: "command_execution", command: 'powershell -Command "Set-Content NOTES.md Notes"', status: "in_progress" },
    });
    emit({
      type: "item.completed",
      item: { id: "item_0", type: "command_execution", command: 'powershell -Command "Set-Content NOTES.md Notes"', exitCode: 1, status: "failed" },
    });
    err("windows sandbox failed: helper_unknown_error: setup refresh had errors");
    process.exitCode = 1;
    return;
  }
  if (prompt.includes("FAKE:slow")) {
    // Runs until it is stopped, finishing a command every few seconds.
    const commands = ["rg -n \"quota\" server", "Get-Content server/panel.mjs", "git diff --stat", "npm test"];
    for (let index = 0; ; index += 1) await run(`item_${index}`, commands[index % commands.length], 2600);
    return;
  }

  await run("item_0", "rg -n \"usageSnapshot\" server");
  await run("item_1", "Get-Content server/tools.mjs | Select-Object -First 120");
  say("item_2", review ? "Сверяю замечания с кодом…" : "Смотрю, как устроены задания и квота…", "commentary");
  await run("item_3", "git log --oneline -5");
  let message;
  if (review) {
    message = [
      "## Findings",
      "",
      "[P1] server/tools.mjs:123 — `usageAfter` is read after the run, but a job that fails before `ran` is set would report the previous reading as its own. " +
        "The report guards against it with `job.ran`; make sure the panel data does the same.",
      "",
      "[P2] server/codex.mjs:88 — the vendor path is built for every package layout on every lookup. Harmless, but it doubles the `stat` calls.",
      "",
      "Checked: the scratch directory is removed before the job settles, and reviews pass `--ephemeral`, so no thread is saved.",
    ].join("\n");
  } else if (prompt.includes("[P1]")) {
    // A fix job: the review findings are in the prompt, so the stand-in makes the change it is asked for.
    if (directory && existsSync(directory)) {
      writeFileSync(path.join(directory, "REVIEW-FIXES.md"), "# Review fixes\n\nApplied by the stand-in for Codex.\n");
    }
    message =
      "Исправил подтверждённые замечания ревью и описал правки в REVIEW-FIXES.md. Проверил `node --check server/*.mjs` — ошибок нет.";
  } else if (prompt.includes("FAKE:run")) {
    // An execution changes the directory it works in, the way a real run would.
    if (directory && existsSync(directory)) {
      writeFileSync(path.join(directory, "NOTES.md"), "# Notes\n\nAdded by the stand-in for Codex.\n");
    }
    message =
      "Создал NOTES.md с кратким описанием модуля и добавил ссылку на него в README. Проверил `node --check server/*.mjs` — ошибок нет.";
  } else {
    message = [
      "## План",
      "",
      "1. **Данные.** Добавить в `codex_status`, `codex_usage` и `codex_job` поле `structuredContent` — те же сведения объектом для панели. Текст в `content` остаётся для агента без изменений.",
      "2. **Ресурс.** Сервер отдаёт страницу панели как ресурс `ui://agent-bridge/panel.html` с типом `text/html;profile=mcp-app` и объявляет возможность `resources`.",
      "3. **Манифест.** Раздел `ui.surfaces` с одним элементом: `id`, `title`, `server`, `resourceUri`, `availability: \"session\"`.",
      "4. **Страница.** Без внешних зависимостей: рукопожатие `ui/initialize` → `ui/notifications/initialized`, далее `tools/call`. Данные обновляются опросом; задания — каждые 2 секунды, пока что-то выполняется.",
      "5. **Проверка.** Стенд с поддельным Codex: настоящий сервер, настоящие задания, нулевой расход квоты.",
      "",
      "Риск: хост может ограничивать размер результата для страницы, поэтому длинный результат раскрывается отдельным запросом.",
    ].join("\n");
  }
  say("item_4", message, "final_answer");
  finalEmit({ type: "turn.completed", usage: { input_tokens: 88213, cached_input_tokens: 54900, output_tokens: 4120 } });
  if (outputFile) writeFileSync(outputFile, message);
}
