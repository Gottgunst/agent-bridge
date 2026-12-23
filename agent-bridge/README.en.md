# Agent Bridge

[Русский](README.md) · **English**

A ZCode plugin that delegates planning, code review and execution to two CLI agents — Codex and Kimi — plus a review-plus-fix loop: the agent finds the findings and fixes the confirmed ones. Codex works through the installed Codex CLI and your ChatGPT login — no OpenAI API keys; Kimi works through Kimi Code CLI and your `kimi login`. Codex runs planning and review in read-only mode. For Kimi, this restriction comes from the prompt. Execution works in a separate git worktree by default. A panel with plan quota, provider and model defaults and jobs opens next to the session, and `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` and their twins `kimi-reviewer`, `kimi-planner`, `kimi-runner`, `kimi-fixer` appear in the subagent list. The same piece of work can go to both networks in parallel — for example, a Codex review and a Kimi review at the same time.

## How to use it

- Ask the assistant in your own words: "send the uncommitted changes in project X to Codex for review, check the error handling", "have Codex plan the payments feature" or "have Codex add the discounts". The same works for Kimi: "send it to Kimi for review", "have Kimi do it", "review in both networks in parallel".
- `/codex-review` — review of files, a branch or a commit; without an argument it reviews the uncommitted changes. `/kimi-review` — the same by Kimi; started together, they run in parallel.
- `/codex-fix` — the whole loop: review, verification of the findings against the code, and the agent fixes the confirmed ones in the project directory; no auto-commit. `/kimi-fix` — the same for Kimi.
- `/codex-plan` — a plan, or a refinement of an earlier one.
- `/codex-run` — have Codex carry out a task and change files. `/kimi-plan` and `/kimi-run` — the same for Kimi.
- `/codex-sub-review`, `/codex-sub-plan`, `/codex-sub-run`, `/codex-sub-fix` — the same, but always through a subagent: the job goes to the background by your choice, not at the assistant's discretion. `/kimi-sub-review`, `/kimi-sub-plan`, `/kimi-sub-run`, `/kimi-sub-fix` — their twins for Kimi.
- `/codex` — a summary that costs no quota: both CLIs, settings, models, session jobs.
- **Agent Bridge panel** — open it next to the session through the panels button for live status without spending quota.
- **Subagents** — ask "let codex-reviewer look at the branch" to run the job in the background and return a finished report to the assistant. See "Subagents" below.

## The panel

The panel shows:

- **CLI status** — whether Codex and Kimi Code are found, their versions, whether Codex is logged in and whether a Kimi login is stored.
- **Codex quota and Kimi quota** — two blocks of the panel. “Codex quota” holds the five-hour and weekly windows with reset timers, rate-limit reset credits and token statistics; an exhausted limit is called out separately. “Kimi quota” sits below it and is shown even when the ChatGPT plan cannot be read or Codex CLI is not installed. If Kimi quota is unavailable, the panel gives the reason. Known reasons are localized in Russian and English.
- **Default providers and models** — a separate block for planning, review and execution. Codex and Kimi buttons choose the provider for calls that omit `provider` and mark the active choice. Each block has two rows, Codex and Kimi, with their own model and effort dropdowns. A line shows where the values come from (the panel, plugin settings, Codex config or Kimi config). Changes save immediately, warnings flag unsupported values, and the reset button in a row drops the saved choice for that slot.
- **Session jobs** — status, elapsed time, command count and what the agent is doing right now. Kimi jobs carry a "Kimi" badge. Stop a job, or expand and copy a finished result. In an empty list, click `/codex-plan`, `/codex-review`, `/codex-run`, `/kimi-plan`, `/kimi-review` or `/kimi-run` (or focus a command and press Enter or Space) to copy it to the clipboard and see "Copied".

While something is running, the panel reads the jobs every 2 seconds, otherwise less often; a hidden panel reads nothing. Theme, fonts and language follow ZCode (Russian or English). Only the jobs started in the same session are visible.

A choice made in the panel is saved to `~/.agent-bridge/settings.json` and applies to every session until reset. It beats the plugin settings; deleting the file restores things as they were.

## What you see along the way

- **Progress.** While Codex works, the bridge reports every 10 seconds how long it has been, how many commands have run and what Codex is doing now. For a long plan the assistant waits in portions and writes a status line between them. The same is visible in the panel.
- **Stages.** The assistant keeps three items in its todo list: the brief for Codex, the work at Codex, the verification and the report.
- **The report.** First the verdict, then the findings with file and line; confirmed and rejected ones are marked. It ends with the time, the model and token usage when available. Codex jobs also have a `Plan usage` line.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex_status` | No quota: whether the CLIs are found, whether Codex is logged in and whether a Kimi login is stored (`providers.kimi.loggedIn`), slots, routing providers and available models |
| `codex_usage` | No quota: ChatGPT windows, reset times, reset credits and token statistics, then Kimi Code plan windows and the extra-usage wallet |
| `codex_defaults` | Show, save or reset Codex and Kimi slots and the routing provider for planning, review and execution. The panel uses this tool to save choices |
| `codex_plan` | A plan for the repository, or a refinement in the same conversation (`thread_id`); `provider: "kimi"` hands the work to Kimi |
| `codex_review` | Review: uncommitted changes, a branch against `base`, one commit, or specific files; `provider` picks the network |
| `codex_run` | Execution: the agent changes files — a bridge tool that writes |
| `kimi_plan`, `kimi_review`, `kimi_run` | The same three calls pinned to Kimi: handy to hand work to Kimi in words, or to run next to Codex |
| `codex_job` | Wait for a job, list the session's jobs, or stop one — shared by both providers |

Plans are kept in the Codex history so you can return to them. Reviews run without a saved session. Kimi saves every job as a session automatically, and the `thread_id` of its result is that session's id.

### Execution

- Without `where`, the bridge creates a git worktree and a `codex/…` branch from the project's last commit. Codex works there, and after success the bridge commits the result. The project directory is untouched, but Codex cannot see its uncommitted edits.
- `where: in-place` — Codex edits the project directory itself; the bridge commits nothing unless asked. Only when the user explicitly asked for work in their directory.
- `thread_id` continues an execution in the same worktree.
- If an execution does not finish — stopped, crashed, or out of time — the bridge removes its own worktree and the branch made for it: there is nothing in them worth keeping. A follow-up's directory is not the bridge's, and it is left alone.
- Worktrees live in `~/.agent-bridge/worktrees`. Merging the branch and deleting the worktree of a finished execution is up to you.

## Kimi Code CLI

The second provider is Moonshot AI's [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) (binary `kimi`). Not to be confused with the archived Python package `kimi-cli`.

- **Install and login:** `npm install -g @moonshot-ai/kimi-code`, then `kimi login` (a Kimi Code subscription; on Windows the CLI runs on top of Git Bash). A Moonshot platform key also works if it is set in `~/.kimi-code/config.toml`.
- **Choosing Kimi** — the `provider: "kimi"` argument, the `kimi_plan`/`kimi_review`/`kimi_run` tools, or Kimi as the routing provider for that kind of work. Set a Kimi model (for example, `kimi-code/kimi-for-coding` or `kimi-code/k3.1-pro`) via `model` or save it in the Kimi slot. The effort works the same way — via `effort` or saved in the Kimi slot; without one, Kimi takes the effort from the `[thinking]` section of its `~/.kimi-code/config.toml`. Only an effort the CLI declares for the model fits (`codex_status` lists them); a model with no declared efforts takes none.
- **Kimi models** — the bridge takes the list from the CLI itself (`kimi provider list --json`): the same models under the same names as in the CLI's own picker, and a model the plan no longer offers leaves the list. A list once read is kept for up to ten minutes, read again as soon as the CLI writes a new model into its `config.toml`, and a model is checked against a fresh list before it is refused. The panel shows the name ("K3.1 Pro", "K2.8 Preview"), while `model` takes the alias (`kimi-code/k3.1-pro`), which `codex_status` and the option's tooltip name. A model missing from the CLI's list is refused; when the list cannot be read, the model passes unchecked and `codex_status` says so.
- **Differences from Codex:**
  - no OS sandbox: for planning and review, "change nothing" holds as an instruction in the prompt — for a guaranteed read-only, use Codex;
  - Kimi jobs have no `Plan usage` line. The Kimi Code plan quota is shown in `codex_usage` and in the panel;
  - the prompt is handed over as a file: the Windows command-line limit does not cap the size of a task.
- **Parallel work:** the job registry is shared, two slots by default (`AGENT_BRIDGE_MAX_CONCURRENT`), so Codex and Kimi run at the same time; both are visible in `codex_job` and the panel.
- **Worktrees** of Kimi get branches prefixed `kimi/…`, Codex ones `codex/…`; the rest (the bridge commits, unfinished work is discarded) works the same.

## Subagents

The plugin ships eight ZCode subagents — four per provider. They appear in the type list next to the built-in `Explore` and `general-purpose` as `agent-bridge:<name>` and, when unique, as the bare `<name>`.

| Subagent | What it does | Tools |
| --- | --- | --- |
| `codex-reviewer` | Sends the code to Codex for review and checks every finding against the code | `codex_review`, `codex_job`, `codex_status`, `codex_usage`, `Read` |
| `codex-planner` | Has Codex write or refine a plan and returns the plan in full | `codex_plan`, `codex_job`, `codex_status`, `codex_usage` |
| `codex-runner` | Has Codex carry out a task and returns the changes, the branch and the commit | `codex_run`, `codex_job`, `codex_status`, `codex_usage` |
| `codex-fixer` | Review plus fix: Codex corrects the confirmed findings in the project directory, no auto-commit | `codex_review`, `codex_run`, `codex_job`, `codex_status`, `codex_usage`, `Read` |
| `kimi-reviewer` | Like `codex-reviewer`, but Kimi does the review — the second network, fit for a parallel review | `kimi_review`, `codex_job`, `codex_status`, `codex_usage`, `Read` |
| `kimi-planner` | Like `codex-planner`, but Kimi writes the plan | `kimi_plan`, `codex_job`, `codex_status`, `codex_usage` |
| `kimi-runner` | Like `codex-runner`, but Kimi executes in a `kimi/…` worktree | `kimi_run`, `codex_job`, `codex_status`, `codex_usage` |
| `kimi-fixer` | Review plus fix by Kimi in the project directory, no auto-commit | `kimi_review`, `kimi_run`, `codex_job`, `codex_status`, `codex_usage`, `Read` |

A subagent is a wrapper around the bridge, not Codex itself. Its model is the ZCode model, not Codex: in this ZCode build the external agents (`codex`, `claude`, `gemini`) are not available as a subagent's brain. The model is inherited from the session unless the definition sets `model`.

Subagents start in three ways: the assistant decides on its own (from a request in words), you name the subagent ("let codex-reviewer look at the branch"), or you use the `/codex-sub-review`, `/codex-sub-plan`, `/codex-sub-run` commands — in the last case the background is guaranteed. Never run the same piece of work twice — as a subagent and directly: running jobs are listed by `codex_job` and in the panel.

A job through a subagent uses its provider's plan quota and some ZCode model tokens — not many, because the subagent has few tools and a short prompt.

- the job runs in the background and does not occupy the assistant's context: only the final report comes back;
- several jobs run in parallel — with each other and with the assistant's own work;
- review findings are verified against the code before they ever reach the assistant.

A subagent does not ask the user: the directory, the scope, the criteria and the constraints must be passed in its task. Jobs it started are visible in the panel like any others.

The definitions live in the plugin's `agents/*.md`. Your own version can go into `~/.zcode/agents/` (all projects) or the project's `.zcode/agents/`. Fields: `name`, `description`, `tools` (an allowlist), `maxTurns` (ZCode gives a subagent 4 turns by default), `model` as `provider/model`, as in ZCode's model picker, and `thoughtLevel`.

## Settings

They live in ZCode under **Settings → Plugins → Agent Bridge**. The plugin settings supply a routing provider for each kind of work, and the model and effort settings apply to the Codex slot.

| Setting | Meaning |
| --- | --- |
| Provider for planning | Who runs `codex_plan` by default: codex or kimi |
| Model for planning | The model in the Codex slot for planning |
| Effort for planning | The effort in the Codex slot for planning |
| Provider for review | Who runs `codex_review` by default |
| Model for review | The model in the Codex slot for review |
| Effort for review | The effort in the Codex slot for review |
| Provider for execution | Who runs `codex_run` by default |
| Model for execution | The model in the Codex slot for execution |
| Effort for execution | The effort in the Codex slot for execution |

When a call omits `provider`, the bridge uses the routing provider for that kind of work: the saved panel choice first, then the plugin setting, then Codex. The model and effort come from the selected provider's slot. The fields resolve individually: a saved panel value takes precedence, followed by the plugin setting for Codex and the provider's CLI config (`~/.codex/config.toml` or `~/.kimi-code/config.toml`), then the CLI's own choice. Explicit `provider`, `model` and `effort` arguments override defaults for one call.

Without arguments, `codex_defaults` shows all slots and routes. Pass only `kind` to see the slots for that kind of work. To make changes, pass `kind` (`plan`, `review` or `run`):

- `provider` (`codex` or `kimi`) with `model` and/or `effort` saves those fields in the slot. A `null` value lets the CLI pick.
- `default_provider` sets the provider for calls that omit `provider`.
- `reset: true` with `provider` drops that saved slot. Omit `provider` to reset both slots and the saved routing provider for that kind of work.

An older `codex_defaults` call with just `kind` and `provider` still changes the routing provider. In this call, `provider: null` falls back to the plugin settings and keeps both slots. When saving a slot's `model` or `effort`, include `default_provider` if you also want to change the routing provider in the same call.

When reading older settings, the bridge moves the saved model to the slot of the provider previously used for that kind of work. It uses the saved provider first, then the plugin setting, then Codex. A saved provider remains the routing provider. For Kimi, the bridge moves only the model and Kimi reads its effort from its config.

`codex_status` shows the slots, routing providers, models and their supported efforts. The bridge rejects an explicitly named model when its name identifies it as belonging to another provider. When the catalog is available, it also checks the model against the selected provider's list and checks Codex effort against the model's supported efforts. The error names the source of the value. If Codex's `app-server` fails, `codex_status` reports the error and the bridge skips the Codex catalog check. The bridge uses a built-in catalog for Kimi.

A choice saved in the panel applies from the next job; no session restart is needed. The server reads the plugin settings at startup: if you changed them, start a new task.

## Quota

Codex jobs consume quota in the five-hour and weekly ChatGPT plan windows. The `Plan usage` line shows window usage after the call and the previous value if it changed. `codex_usage` and the panel read the same data without spending quota. The daily token report lags behind, so today's tokens appear there later.

After the ChatGPT windows, `codex_usage` reports the Kimi Code plan quota. The bridge reads the same `/usages` endpoint as the CLI's `/usage` command: the five-hour window, the weekly window, the monthly caps (total and coding) and the extra-usage wallet. Whatever the plan does not report is left out — the weekly window on some plans, the wallet on plans without one.

The Kimi access token lasts fifteen minutes. If it expires and a refresh token is stored, the bridge runs `kimi login` to renew it without opening a browser or spending quota. If the CLI has cleared both tokens after revocation, the bridge asks you to run `kimi login` manually and leaves the device-code flow to that manual login. If a renewal falls into that flow anyway, the bridge stops the process and the panel reports that the CLI opened the login page.

## Technical settings

They are set as server environment variables in `.mcp.json` (the `env` field):

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_BRIDGE_PLAN_PROVIDER`, `AGENT_BRIDGE_REVIEW_PROVIDER`, `AGENT_BRIDGE_RUN_PROVIDER` | empty | The default provider of a role: `codex` or `kimi` |
| `AGENT_BRIDGE_PLAN_MODEL`, `AGENT_BRIDGE_PLAN_EFFORT` | empty | The Codex planning slot settings |
| `AGENT_BRIDGE_REVIEW_MODEL`, `AGENT_BRIDGE_REVIEW_EFFORT` | empty | The Codex review slot settings |
| `AGENT_BRIDGE_RUN_MODEL`, `AGENT_BRIDGE_RUN_EFFORT` | empty | The Codex execution slot settings |
| `AGENT_BRIDGE_CODEX` | unset | Path to the Codex executable, if the automatic search does not fit |
| `AGENT_BRIDGE_KIMI` | unset | Path to the Kimi executable (`kimi`), if the automatic search does not fit |
| `AGENT_BRIDGE_WORKTREE_ROOT` | `~/.agent-bridge/worktrees` | Where the bridge creates execution worktrees |
| `AGENT_BRIDGE_HOME` | `~/.agent-bridge` | Where the bridge keeps the provider and model choices saved from the panel (`settings.json`) |
| `AGENT_BRIDGE_TIMEOUT_MS` | `1200000` | The limit for one job, after which the agent is stopped |
| `AGENT_BRIDGE_MAX_CONCURRENT` | `2` | How many jobs run at the same time; both providers share the slots |
| `AGENT_BRIDGE_DEBUG` | off | A trace of the CLI search on stderr |

## Requirements

- To use Codex, install the Codex CLI (`npm install -g @openai/codex`) and run `codex login`.
- To use Kimi, install the Kimi Code CLI (`npm install -g @moonshot-ai/kimi-code`) and run `kimi login`. Kimi jobs and quota reporting also work with only the Kimi Code CLI installed.
- ZCode finds `node` for MCP servers on its own; a global Node is not needed.

The plugin looks for the Codex executable in the `AGENT_BRIDGE_CODEX` override, in `PATH`, and in the global installs of npm, fnm and pnpm; Kimi — in `AGENT_BRIDGE_KIMI`, in `PATH` and in the global npm installs. The models, the quota windows and the token statistics of Codex are read through `codex app-server` and cost no quota.

## How the panel works

The panel is the `ui/panel.html` page, served by the bridge's server as an MCP resource `ui://agent-bridge/panel.html` of type `text/html;profile=mcp-app`; the manifest declares it in `ui.surfaces` with `availability: session`. ZCode shows it in a sandboxed frame with no network access, over the MCP Apps protocol: the page performs a `ui/initialize` handshake and then calls the bridge's tools through the host. The data arrives in the `structuredContent` field of `codex_status`, `codex_usage` and `codex_job`; the text in `content` reaches the assistant unchanged. The page has no external dependencies.

## Limitations

- The agent does not see the ZCode conversation: constraints and accepted decisions are passed in `context`.
- Every Codex conversation carries a large fixed context from global instructions. On a small repository a review took from 11 seconds on `gpt-6-luna` to 81 seconds on `gpt-6.2-sol`, a plan from 19 seconds to a minute and a half and from 60 to 190 thousand input tokens, most of them cached.
- The agents' findings are sometimes imprecise in the details: check them against the code before fixing.
- In a directory without git, the `uncommitted`, `branch` and `commit` review scopes are unavailable: use `files`, and for execution `where: in-place`.
- Codex cannot write to the shared `.git` directory from a linked worktree, which is why the bridge commits.
- Kimi has no OS sandbox. The stream-json format and the shape of the `provider list` answer may change in a newer Kimi Code CLI — on a mismatch a Kimi job returns an error, or the bridge is left without the model list (the model passes unchecked), and the bridge keeps working for Codex.
- A subagent does not make the CLI the brain of ZCode: the ZCode model does the reasoning, and the CLI only carries out the task it is given, through the bridge.

## When the Windows sandbox refuses to write

Before every execution task the Codex sandbox grants a write ACE on the project directory to its own token. That means changing the directory's ACL, and only the owner may do that. When the project directory or its `.git` is owned by another account — for example, the project was moved from another computer and the owner is a SID that does not exist on this one — the grant fails: reads keep working while every change dies with "Failed to write file". The check: `codex doctor` reports `sandbox provisioning: failed`, details are in `~/.codex/.sandbox/sandbox.*.log`. The bridge recognizes this outcome and names the cause and the repair itself instead of a bare "Codex finished without a final message".

The repair is giving the directory an owner from this machine, as administrator:

```bash
takeown /F "D:\work\project"
takeown /F "D:\work\project\.git"
```

## Testing without ZCode

`tests/smoke.mjs` is a minimal MCP client that speaks to the server the same protocol ZCode does.

```bash
node tests/smoke.mjs tools                               # the tool list
node tests/smoke.mjs status                              # both CLIs, settings and models, no quota
node tests/smoke.mjs call codex_usage '{}'               # both plans and Codex token statistics, no quota spent
node tests/smoke.mjs call codex_review '{"cwd": "D:/work/project", "scope": "uncommitted", "model": "gpt-6-luna"}'
node tests/jobs.mjs D:/work/project                      # scenario: a job without waiting, the result, a cancellation
node tests/run.mjs D:/work/project                       # scenario of an execution stopped by hand
```

The `codex_plan`, `codex_review`, `codex_run` calls and their `kimi_*` twins of this client do real work and spend plan quota.

The panel scenarios spend no quota: the bridge talks to stand-ins for the CLIs (`tests/fake-codex.mjs` and `tests/fake-kimi.mjs` answer every bridge command with plausible data; your real configs are not read).

```bash
node tests/panel.mjs            # server: the page as a resource, tool data, jobs of every state
node tests/panel-page.mjs       # page: the handshake, theme and language, quota, jobs, actions — on a DOM model under Node
node tests/panel.mjs --serve 4173   # the same, then the page in a stand-in host: http://127.0.0.1:4173/
node tests/agents.mjs           # the subagent definitions: read by ZCode's own parser, tools checked against the server
node tests/sandbox.mjs          # a task the sandbox left without write access: cause and repair in the report
```

The `--serve` stand repeats what ZCode's host does: the handshake, the context, the page's security policy and tool calls against the real server. The `theme`, `width`, `locale`, `broken` and `hung` parameters set the theme, the width, the language, a silent host and a failing read; `/stats` counts tool calls, `/close` stops the stand.

`tests/agents.mjs` can read the definitions with the parser cut out of the installed ZCode: set `ZCODE_BUNDLE` to the path of your installation's `zcode.cjs` (for example `resources/glm/zcode.cjs` inside the app directory). Without it the checks run through a plain reader — a `..` line says so.
