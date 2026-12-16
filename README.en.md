# Agent Bridge

[Русский](README.md) · **English**

A [ZCode](https://zcode.ai) plugin that delegates planning, code review, execution — and a review-plus-fix loop — to two CLI agents, Codex and Kimi. Codex runs through your ChatGPT login, Kimi through `kimi login`; no API keys needed.

## What you get

- **Plan, review, execute** — the agent reads your project or edits files in a separate git worktree (`codex/…` or `kimi/…` branches); refine plans and continue executions via `thread_id`.
- **Two providers in parallel** — `provider: "kimi"`, the `kimi_plan`/`kimi_review`/`kimi_run` tools or the `/kimi-*` commands hand work to Kimi. Two job slots let a review run in both networks at once.
- **Review plus fix** — the agent finds the findings, they are verified against the code, and the same agent fixes only the confirmed ones in your project directory. No auto-commit.
- **Session panel** — ChatGPT and Kimi Code quotas, reset timers and live jobs. Stop a job, or expand and copy a finished result. When the job list is empty, click `/codex-plan`, `/codex-review`, `/codex-run`, `/kimi-plan`, `/kimi-review` or `/kimi-run` (or focus a command and press Enter or Space) to copy the command and see "Copied".
- **Default providers and models** — for planning, review and execution, the panel shows separate Codex and Kimi rows, both with a model and an effort dropdown, each with the source of the values and a reset for saved choices. Two buttons choose the provider for calls that omit `provider` and mark the active choice. Codex is the fallback when no provider is configured.
- **Eight subagents** — `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` and their `kimi-*` twins run long work in the background and return a finished report; the reviewer checks every finding against the code.
- **Quota-free summaries** — `codex_status`, `codex_usage` and `codex_defaults` read Codex through `app-server` and never spend plan windows. `codex_usage` shows the ChatGPT windows, then reads the Kimi Code plan through its API — its windows, monthly caps and extra usage; the panel draws the Codex quota and the Kimi quota as two separate blocks — the Kimi one also when the ChatGPT plan cannot be read — and names the reason when a quota is unavailable.

![The Agent Bridge panel in ZCode: the state of both agents, the Codex and Kimi quotas, model and effort defaults, session jobs](docs/screenshots/panel.png)

*The panel as of 0.13.2: a status strip per agent, the quotas of both plans, the table of models and efforts with a Codex and a Kimi row for every kind of work, and the jobs of the session.*

## Install

You need [ZCode](https://zcode.ai) and the CLI for the provider you want to use. For Codex, install the [Codex CLI](https://github.com/openai/codex) and run `codex login` with a ChatGPT subscription. For Kimi, install the [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) and run `kimi login`. You can set up both providers.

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

To save a model or effort, pass `kind` (`plan`, `review` or `run`), the slot's `provider` (`codex` or `kimi`), and `model` and/or `effort` to `codex_defaults`. A `null` value lets the CLI pick. Use `default_provider` to set the routing provider for that kind. With `reset: true`, pass `provider` to drop the saved slot, or omit it to reset both slots and the routing provider.

Saved panel choices take precedence over per-kind settings in Settings → Plugins → Agent Bridge. The plugin's model and effort settings apply to the Codex slot. When the bridge reads an older saved model, it places it in the slot of the provider used for that kind of work, including a provider inherited from the plugin settings.

The Kimi access token lasts fifteen minutes. If it expires and a refresh token is stored, the bridge runs `kimi login` to renew it without opening a browser or spending quota. If the CLI has cleared both tokens after revocation, the bridge asks you to run `kimi login` manually. If a renewal falls into the device-code flow, the bridge stops the process and the panel reports that the CLI opened the login page.

The full documentation — tools, subagents, settings, how the panel works and the limitations — lives in [agent-bridge/README.en.md](agent-bridge/README.en.md).

## Development

The tests need no keys and spend no quota: the server and the page are checked against stand-ins for the CLIs (`agent-bridge/tests/fake-codex.mjs`, `agent-bridge/tests/fake-kimi.mjs`).

```bash
cd agent-bridge
node tests/panel.mjs        # server
node tests/panel-page.mjs   # page on a DOM model under Node
node tests/agents.mjs       # subagents: full checks with ZCODE_BUNDLE pointing at your zcode.cjs
```

## License

[MIT](LICENSE)
