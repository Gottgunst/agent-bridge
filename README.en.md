# Codex Bridge

**Русский** · [English](README.en.md)

A [ZCode](https://zcode.ai) plugin that delegates planning, code review, execution — and a review-plus-fix loop — to Codex CLI through your ChatGPT login. No OpenAI API keys needed.

## What you get

- **Plan, review, execute** — Codex reads your project or edits files in a separate git worktree (`codex/…` branches); refine plans and continue executions via `thread_id`.
- **Review plus fix** — Codex finds the findings, they are verified against the code, and Codex fixes only the confirmed ones in your project directory. No auto-commit.
- **Session panel** — ChatGPT plan quota with reset timers, model and effort dropdowns saved as defaults, live jobs: stop, expand, copy the result.
- **Four subagents** — `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` run long work in the background and return a finished report; the reviewer checks every finding against the code.
- **Quota-free summaries** — `codex_status`, `codex_usage`, `codex_defaults` and the panel talk to Codex through `app-server` and never spend plan windows.

![The Codex Bridge panel in ZCode: plan quota, model defaults, session jobs](docs/screenshots/panel.png)

*The panel next to a session (ZCode dark theme): plan quota with timers, model and effort pickers with their source, a command hint.*

## Install

You need [ZCode](https://zcode.ai) and the [Codex CLI](https://github.com/openai/codex) logged in with ChatGPT (a ChatGPT subscription).

1. Settings → Plugins → **Marketplace Sources** → add this repository's URL (or a local path to it) as a source.
2. Marketplace → Personal → **Codex Bridge** → Install.
3. Start a new session — the `/codex`, `/codex-plan`, `/codex-review`, `/codex-run`, `/codex-sub-*` commands and the panel appear.

## Quick start

- `/codex-review uncommitted changes, check the error handling` — Codex review with every finding verified against the code.
- `/codex-fix …` — review plus fix: Codex corrects the confirmed findings; the changes stay uncommitted next to your own work.
- `/codex-plan add payments` — a plan; `/codex-run add discounts` — execution in a worktree.
- `/codex-sub-review …`, `/codex-sub-fix …` — the same through a subagent: the job runs in the background and returns a finished report.
- `/codex` — a one-call summary that costs no quota: settings, models, plan usage, session jobs.

The full documentation — tools, subagents, settings, how the panel works and the limitations — lives in [codex-bridge/README.md](codex-bridge/README.md) (in Russian).

## Development

The tests need no keys and spend no quota: the server and the page are checked against a stand-in for Codex (`codex-bridge/tests/fake-codex.mjs`).

```bash
cd codex-bridge
node tests/panel.mjs        # server: 46+ checks
node tests/panel-page.mjs   # page: 61 checks on a small DOM model under Node
node tests/agents.mjs       # subagents: full checks with ZCODE_BUNDLE pointing at your zcode.cjs
```

## License

[MIT](LICENSE)
