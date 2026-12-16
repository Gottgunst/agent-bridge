# Codex Bridge

[English](README.en.md) · [Русский](README.md)

A ZCode plugin that delegates planning, code review and execution to two CLI agents — Codex and Kimi — plus a review-plus-fix loop: the agent finds the findings and fixes the confirmed ones. Codex works through the installed Codex CLI and your ChatGPT login — no OpenAI API keys; Kimi works through Kimi Code CLI and your `kimi login`. Planning and review only read the project; execution works in a separate git worktree by default. A panel with plan quota, provider and model defaults and jobs opens next to the session, and `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` and their twins `kimi-reviewer`, `kimi-planner`, `kimi-runner`, `kimi-fixer` appear in the subagent list. The same piece of work can go to both networks in parallel — for example, a Codex review and a Kimi review at the same time.

## How to use it

- Ask the assistant in your own words: "send the uncommitted changes in project X to Codex for review, check the error handling", "have Codex plan the payments feature" or "have Codex add the discounts". The same works for Kimi: "send it to Kimi for review", "have Kimi do it", "review in both networks in parallel".
- `/codex-review` — review of files, a branch or a commit; without an argument it reviews the uncommitted changes. `/kimi-review` — the same by Kimi; started together, they run in parallel.
- `/codex-fix` — the whole loop: review, verification of the findings against the code, and the agent fixes the confirmed ones in the project directory; no auto-commit. `/kimi-fix` — the same for Kimi.
- `/codex-plan` — a plan, or a refinement of an earlier one.
- `/codex-run` — have Codex carry out a task and change files. `/kimi-plan` and `/kimi-run` — the same for Kimi.
- `/codex-sub-review`, `/codex-sub-plan`, `/codex-sub-run`, `/codex-sub-fix` — the same, but always through a subagent: the job goes to the background by your choice, not at the assistant's discretion. `/kimi-sub-review`, `/kimi-sub-plan`, `/kimi-sub-run`, `/kimi-sub-fix` — their twins for Kimi.
- `/codex` — a summary that costs no quota: both CLIs, settings, models, session jobs.

## The panel

The panel shows:

- **CLI status** — Codex and Kimi Code: whether each is found, and the version; for Codex also whether it is logged in, for Kimi a reminder about `kimi login`, because its login state is not visible headless.
- **Plan quota** — the five-hour and weekly Codex windows with reset timers, rate-limit reset credits and token statistics; an exhausted limit is called out separately. Kimi has no headless usage report.
- **Provider and model defaults** — for planning, review and execution: provider (codex or kimi), model and effort are picked from dropdowns and saved at once. The model list follows the provider. Next to them you can see where the current value comes from; an unsupported combination is highlighted, and "reset" hands control back to the plugin settings.
- **Session jobs** — status, elapsed time, command count and what the agent is doing right now; Kimi jobs carry a "Kimi" badge. A job can be stopped; a finished one can be expanded and its result copied.

While something is running, the panel reads the jobs every 2 seconds, otherwise less often; a hidden panel reads nothing. Theme, fonts and language follow ZCode (Russian or English). Only the jobs started in the same session are visible.

A choice made in the panel is saved to `~/.codex-bridge/settings.json` and applies to every session until reset. It beats the plugin settings; deleting the file restores things as they were.

## What you see along the way

- **Progress.** While Codex works, the bridge reports every 10 seconds how long it has been, how many commands have run and what Codex is doing now. For a long plan the assistant waits in portions and writes a status line between them. The same is visible in the panel.
- **Stages.** The assistant keeps three items in its todo list: the brief for Codex, the work at Codex, the verification and the report.
- **The report.** First the verdict, then the findings with file and line; confirmed and rejected ones are marked. At the end — the time, the model, the token usage and a `Plan usage` line.

## Tools

| Tool | Purpose |
| --- | --- |
| `codex_status` | No quota: are Codex and Kimi found, is Codex logged in, the defaults, the models of both |
| `codex_usage` | No quota: Codex plan window usage, reset times, reset credits, token statistics. Kimi has no headless report |
| `codex_defaults` | Show or save the default provider, model and effort for plan/review/run; the panel saves through it too |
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
- Worktrees live in `~/.codex-bridge/worktrees`. Merging the branch and deleting the worktree of a finished execution is up to you.

## Kimi Code CLI

The second provider is Moonshot AI's [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) (binary `kimi`). Not to be confused with the archived Python package `kimi-cli`.

- **Install and login:** `npm install -g @moonshot-ai/kimi-code`, then `kimi login` (a Kimi Code subscription; on Windows the CLI runs on top of Git Bash). A Moonshot platform key also works if it is set in `~/.kimi-code/config.toml`.
- **Choosing Kimi:** the `provider: "kimi"` argument, a Kimi model in `model` (for example `kimi-code/kimi-for-coding` or `kimi-code/k3.1-pro`), or the `kimi_plan`/`kimi_review`/`kimi_run` tools.
- **Differences from Codex:**
  - no OS sandbox: for planning and review, "change nothing" holds as an instruction in the prompt — for a guaranteed read-only, use Codex;
  - the reasoning effort comes only from `~/.kimi-code/config.toml` (the `[thinking]` section); the `effort` argument does not reach Kimi, and the bridge says so;
  - no usage or token report: `codex_usage` and the panel show Codex only, and Kimi jobs carry no `Plan usage` line;
  - the prompt is handed over as a file: the Windows command-line limit does not cap the size of a task.
- **Parallel work:** the job registry is shared, two slots by default (`CODEX_BRIDGE_MAX_CONCURRENT`), so Codex and Kimi run at the same time; both are visible in `codex_job` and the panel.
- **Worktrees** of Kimi get branches prefixed `kimi/…`, Codex ones `codex/…`; the rest (the bridge commits, unfinished work is discarded) works the same.

## Subagents

The plugin ships eight ZCode subagents — four per provider. They appear in the type list next to the built-in `Explore` and `general-purpose` as `codex-bridge:<name>` and, when unique, as the bare `<name>`.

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

A job through a subagent costs both the Codex quota and the ZCode model's tokens — not many, because the subagent has few tools and a short prompt. In return:

- the job runs in the background and does not occupy the assistant's context: only the final report comes back;
- several jobs run in parallel — with each other and with the assistant's own work;
- review findings are verified against the code before they ever reach the assistant.

A subagent does not ask the user: the directory, the scope, the criteria and the constraints must be passed in its task. Jobs it started are visible in the panel like any others.

The definitions live in the plugin's `agents/*.md`. Your own version can go into `~/.zcode/agents/` (all projects) or the project's `.zcode/agents/`. Fields: `name`, `description`, `tools` (an allowlist), `maxTurns` (ZCode gives a subagent 4 turns by default), `model` as `provider/model`, as in ZCode's model picker, and `thoughtLevel`.

## Settings

They live in ZCode: **Settings → Plugins → Codex Bridge**. An empty value means "take it from the Codex setting" (`~/.codex/config.toml`).

| Setting | Meaning |
| --- | --- |
| Provider for planning | Who runs `codex_plan` by default: codex or kimi |
| Model for planning | The model of `codex_plan`, if the call does not name one |
| Effort for planning | The effort of `codex_plan`, if the call does not name one |
| Provider for review | Who runs `codex_review` by default |
| Model for review | The model of `codex_review`, if the call does not name one |
| Effort for review | The effort of `codex_review`, if the call does not name one |
| Provider for execution | Who runs `codex_run` by default |
| Model for execution | The model of `codex_run`, if the call does not name one |
| Effort for execution | The effort of `codex_run`, if the call does not name one |

The `provider`, `model` and `effort` arguments of a call override everything for that one call. Below them, in order: the choice saved in the panel (`codex_defaults`), then the plugin settings, then the CLI setting (`~/.codex/config.toml` or `~/.kimi-code/config.toml`), then the CLI decides by itself. `codex_status` lists the models and each one's efforts. The bridge validates the combination before calling: a model is checked against its provider's list, an effort against the model's efforts, and a model of one provider under the other is rejected with a hint. When a value is unusable, the bridge names its source — an argument, the panel or a setting — and rejects the call.

A choice saved in the panel applies from the next job; no session restart is needed. The server reads the plugin settings at startup: if you changed them, start a new task.

## Quota

Codex does not spend a token counter but the ChatGPT plan windows: the five-hour and the weekly one, each as a percentage. Every job ends with a `Plan usage` line showing the windows after the call and, if they changed, the value before it. The same data, without calling Codex, is shown by `codex_usage` and the panel. The daily token report lags behind, so today's tokens appear there later.

## Technical settings

They are set as server environment variables in `.mcp.json` (the `env` field):

| Variable | Default | Meaning |
| --- | --- | --- |
| `CODEX_BRIDGE_PLAN_PROVIDER`, `CODEX_BRIDGE_REVIEW_PROVIDER`, `CODEX_BRIDGE_RUN_PROVIDER` | empty | The default provider of a role: `codex` or `kimi` |
| `CODEX_BRIDGE_PLAN_MODEL`, `CODEX_BRIDGE_PLAN_EFFORT` | empty | The planning settings, at the environment level |
| `CODEX_BRIDGE_REVIEW_MODEL`, `CODEX_BRIDGE_REVIEW_EFFORT` | empty | The review settings |
| `CODEX_BRIDGE_RUN_MODEL`, `CODEX_BRIDGE_RUN_EFFORT` | empty | The execution settings |
| `CODEX_BRIDGE_CODEX` | unset | Path to the Codex executable, if the automatic search does not fit |
| `CODEX_BRIDGE_KIMI` | unset | Path to the Kimi executable (`kimi`), if the automatic search does not fit |
| `CODEX_BRIDGE_WORKTREE_ROOT` | `~/.codex-bridge/worktrees` | Where the bridge creates execution worktrees |
| `CODEX_BRIDGE_HOME` | `~/.codex-bridge` | Where the bridge keeps the provider and model choices saved from the panel (`settings.json`) |
| `CODEX_BRIDGE_TIMEOUT_MS` | `1200000` | The limit for one job, after which the agent is stopped |
| `CODEX_BRIDGE_MAX_CONCURRENT` | `2` | How many jobs run at the same time; both providers share the slots |
| `CODEX_BRIDGE_DEBUG` | off | A trace of the CLI search on stderr |

## Requirements

- Codex CLI (`npm install -g @openai/codex`) and a completed login (`codex login`) — the primary provider.
- Kimi Code CLI (`npm install -g @moonshot-ai/kimi-code`) and a completed login (`kimi login`) — for the second provider; without it the `kimi_*` tools and the `kimi` provider are unavailable, everything else works.
- ZCode finds `node` for MCP servers on its own; a global Node is not needed.

The plugin looks for the Codex executable in the `CODEX_BRIDGE_CODEX` override, in `PATH`, and in the global installs of npm, fnm and pnpm; Kimi — in `CODEX_BRIDGE_KIMI`, in `PATH` and in the global npm installs. The models, the quota windows and the token statistics of Codex are read through `codex app-server` and cost no quota.

## How the panel works

The panel is the `ui/panel.html` page, served by the bridge's server as an MCP resource `ui://codex-bridge/panel.html` of type `text/html;profile=mcp-app`; the manifest declares it in `ui.surfaces` with `availability: session`. ZCode shows it in a sandboxed frame with no network access, over the MCP Apps protocol: the page performs a `ui/initialize` handshake and then calls the bridge's tools through the host. The data arrives in the `structuredContent` field of `codex_status`, `codex_usage` and `codex_job`; the text in `content` reaches the assistant unchanged. The page has no external dependencies.

## Limitations

- The agent does not see the ZCode conversation: constraints and accepted decisions are passed in `context`.
- Every Codex conversation carries a large fixed context from global instructions. On a small repository a review took from 11 seconds on `gpt-6-luna` to 81 seconds on `gpt-6.2-sol`, a plan from 19 seconds to a minute and a half and from 60 to 190 thousand input tokens, most of them cached.
- The agents' findings are sometimes imprecise in the details: check them against the code before fixing.
- In a directory without git, the `uncommitted`, `branch` and `commit` review scopes are unavailable: use `files`, and for execution `where: in-place`.
- Codex cannot write to the shared `.git` directory from a linked worktree, which is why the bridge commits.
- Kimi has no OS sandbox and no headless usage report, and the bridge cannot see its login state. The stream-json format and the model list may change in a newer Kimi Code CLI — on a mismatch a Kimi job returns an error, and the bridge keeps working for Codex.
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
node tests/smoke.mjs call codex_usage '{}'               # quota windows and token statistics, no quota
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
