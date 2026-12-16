# Agent Bridge

**Русский** · [English](README.en.md)

A [ZCode](https://zcode.ai) plugin that delegates planning, code review, execution — and a review-plus-fix loop — to two CLI agents, Codex and Kimi. Codex runs through your ChatGPT login, Kimi through `kimi login`; no API keys needed.

## What you get

- **Plan, review, execute** — the agent reads your project or edits files in a separate git worktree (`codex/…` or `kimi/…` branches); refine plans and continue executions via `thread_id`.
- **Two providers in parallel** — work goes to Codex by default; `provider: "kimi"`, the `kimi_plan`/`kimi_review`/`kimi_run` tools or the `/kimi-*` commands hand it to Kimi, and two job slots let a review run in both networks at once.
- **Review plus fix** — the agent finds the findings, they are verified against the code, and the same agent fixes only the confirmed ones in your project directory. No auto-commit.
- **Session panel** — ChatGPT plan quota with reset timers, provider, model and effort dropdowns saved as defaults, live jobs: stop, expand, copy the result.
- **Eight subagents** — `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` and their `kimi-*` twins run long work in the background and return a finished report; the reviewer checks every finding against the code.
- **Quota-free summaries** — `codex_status`, `codex_usage`, `codex_defaults` and the panel talk to Codex through `app-server` and never spend plan windows.

![The Agent Bridge panel in ZCode: plan quota, model defaults, session jobs](docs/screenshots/panel.png)

*The panel next to a session (ZCode dark theme): plan quota with timers, model and effort pickers with their source, a command hint.*

## Install

You need [ZCode](https://zcode.ai) and the [Codex CLI](https://github.com/openai/codex) logged in with ChatGPT (a ChatGPT subscription). For the second provider — the [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) with `kimi login`; without it everything else works as before.

1. Settings → Plugins → **Marketplace Sources** → add this repository's URL (or a local path to it) as a source.
2. Marketplace → Personal → **Agent Bridge** → Install.
3. Start a new session — the `/codex`, `/codex-plan`, `/codex-review`, `/codex-run`, `/codex-sub-*` commands, their `/kimi-*` twins and the panel appear.

**Migrating from codex-bridge:** before 0.12 the plugin was called Codex Bridge. Remove the old plugin, install Agent Bridge from the same source, and start a new session: tool names change their prefix (`mcp__plugin_agent-bridge_agent-bridge__…`) and the environment variables become `AGENT_BRIDGE_*`. The choices saved from the panel live in `~/.codex-bridge/settings.json` — move that file to `~/.agent-bridge/settings.json` (or point `AGENT_BRIDGE_HOME` at the old directory) before the panel saves anew.

## Quick start

- `/codex-review uncommitted changes, check the error handling` — Codex review with every finding verified against the code.
- `/kimi-review …` — the same by Kimi; together with `/codex-review` — a review in both networks in parallel.
- `/codex-fix …`, `/kimi-fix …` — review plus fix: the same agent corrects the confirmed findings; the changes stay uncommitted next to your own work.
- `/codex-plan add payments` — a plan; `/codex-run add discounts` — execution in a worktree. `/kimi-plan`, `/kimi-run` — the same for Kimi.
- `/codex-sub-review …`, `/codex-sub-fix …` (and `/kimi-sub-*`) — the same through a subagent: the job runs in the background and returns a finished report.
- `/codex` — a one-call summary that costs no quota: both CLIs, settings, models, session jobs.

The full documentation — tools, subagents, settings, how the panel works and the limitations — lives in [agent-bridge/README.en.md](agent-bridge/README.en.md).

## Development

The tests need no keys and spend no quota: the server and the page are checked against stand-ins for the CLIs (`agent-bridge/tests/fake-codex.mjs`, `agent-bridge/tests/fake-kimi.mjs`).

```bash
cd agent-bridge
node tests/panel.mjs        # server: 46+ checks
node tests/panel-page.mjs   # page: 61 checks on a small DOM model under Node
node tests/agents.mjs       # subagents: full checks with ZCODE_BUNDLE pointing at your zcode.cjs
```

## License

[MIT](LICENSE)
