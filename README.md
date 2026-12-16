# Agent Bridge

[English](README.en.md) · **Русский**

Плагин [ZCode](https://zcode.ai), который поручает планирование, ревью и исполнение кода двум CLI-агентам — Codex и Kimi. Codex работает через установленный Codex CLI и ваш вход в ChatGPT, Kimi — через Kimi Code CLI и `kimi login`; ключи API не нужны.

> A ZCode plugin that delegates planning, code review, execution and a review-plus-fix loop to Codex CLI and Kimi Code CLI through your logins (no API keys). Ships a live session panel, editable provider and model defaults and eight subagents that run the work in the background.

## Возможности

- **План, ревью и исполнение** — агент читает проект или меняет файлы в отдельном рабочем дереве git (`codex/…` или `kimi/…`); уточнение плана и продолжение исполнения через `thread_id`.
- **Два провайдера и параллельная работа** — `provider: "kimi"`, инструменты `kimi_plan`/`kimi_review`/`kimi_run` или команды `/kimi-*` направляют работу Kimi. Два слота заданий позволяют, например, запустить ревью в двух сетях одновременно.
- **Ревью с исправлением** — агент находит замечания, они проверяются по коду, подтверждённые он же правит в каталоге проекта; без автокоммита.
- **Панель сессии** — квоты планов ChatGPT и Kimi Code, таймеры сброса и задания живьём. Задание можно остановить, а у завершённого раскрыть и скопировать результат. Пока заданий нет, щелчок по `/codex-plan`, `/codex-review`, `/codex-run`, `/kimi-plan`, `/kimi-review` или `/kimi-run` (либо Enter или пробел на выбранной команде) копирует команду и показывает «Скопировано».
- **Провайдеры и модели по умолчанию** — для планирования, ревью и исполнения панель показывает отдельные строки Codex и Kimi, в каждой свои списки модели и усилия, источник значений и сброс сохранённого выбора. Две кнопки выбирают провайдера для вызовов без `provider` и отмечают активного. Если провайдер нигде не задан, работает Codex.
- **Субагенты** — `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` и их близнецы `kimi-*` уходят в фон и возвращают готовый отчёт; ревьюер проверяет замечания по коду.
- **Без расхода квоты на сводку** — `codex_status`, `codex_usage`, `codex_defaults` и панель читают Codex через `app-server`, а план Kimi Code — через его API, и не тратят окна планов. `codex_usage` показывает окна ChatGPT, затем окна, месячные лимиты и дополнительный объём плана Kimi Code; панель рисует квоту Kimi под квотой ChatGPT — и тогда, когда план ChatGPT прочитать не удалось, — а если квота недоступна, называет причину.

![Панель Agent Bridge в ZCode: квота плана, модели по умолчанию, задания сессии](docs/screenshots/panel.png)

*Панель рядом с сессией в тёмной теме ZCode.*

## Установка

Нужны: [ZCode](https://zcode.ai), [Codex CLI](https://github.com/openai/codex) с выполненным `codex login` (подписка ChatGPT). Для второго провайдера — [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) с выполненным `kimi login`; без него всё остальное работает как раньше.

1. Settings → Plugins → **Marketplace Sources** → добавить источник: URL этого репозитория (или локальный путь к нему).
2. Marketplace → Personal → **Agent Bridge** → Install.
3. Начните новую сессию — появятся команды `/codex`, `/codex-plan`, `/codex-review`, `/codex-run`, `/codex-sub-*`, их близнецы `/kimi-*` и панель.

**Переход с codex-bridge:** до версии 0.12 плагин назывался Codex Bridge. Удалите старый плагин, установите Agent Bridge из этого же источника и начните новую сессию: имена инструментов изменят префикс (`mcp__plugin_agent-bridge_agent-bridge__…`), а переменные окружения станут `AGENT_BRIDGE_*`. Сохранённые из панели выборы лежат в `~/.codex-bridge/settings.json` — перенесите их в `~/.agent-bridge/settings.json` (или задайте `AGENT_BRIDGE_HOME` на старый каталог), пока панель не сохранит новое.

## Быстрый старт

- `/codex-review незакоммиченные изменения, проверь обработку ошибок` — ревью Codex с проверкой замечаний по коду.
- `/kimi-review …` — то же руками Kimi; вместе с `/codex-review` — ревью в двух сетях параллельно.
- `/codex-fix …`, `/kimi-fix …` — ревью и исправление: подтверждённые замечания правит тот же агент, правки остаются незакоммиченными.
- `/codex-plan добавить оплату` — план; `/codex-run добавить скидки` — исполнение в рабочем дереве. `/kimi-plan`, `/kimi-run` — то же для Kimi.
- `/codex-sub-review …`, `/codex-sub-fix …` (и `/kimi-sub-*`) — то же через субагента: задание уходит в фон, отчёт приходит готовым.
- `/codex` — сводка без расхода квоты: оба CLI, настройки, модели, задания.

Чтобы сохранить модель или усилие, передайте в `codex_defaults` вид работ `kind` (`plan`, `review` или `run`), провайдера слота `provider` (`codex` или `kimi`) и `model` и/или `effort`. Значение `null` оставляет выбор CLI. Провайдера по умолчанию для вида работ задаёт `default_provider`. С `reset: true` и `provider` сбрасывается сохранённый слот, без `provider` сбрасываются оба слота и провайдер по умолчанию.

Сохранённый выбор панели имеет приоритет над настройками вида работ в Settings → Plugins → Agent Bridge. Настройки модели и усилия плагина относятся к слоту Codex, в этот же слот попадают старые сохранённые `model` и `effort` из плоского формата. Kimi берёт усилие из `~/.kimi-code/config.toml`.

Access-токен Kimi живёт пятнадцать минут. Если он истёк и сохранён refresh-токен, мост обновляет вход через `kimi login` без браузера и расхода квоты. Если CLI очистил оба токена при отзыве входа, мост просит выполнить `kimi login` вручную. Если при обновлении CLI всё же переходит к входу по коду устройства, мост останавливает процесс, а панель сообщает, что CLI открыл страницу входа.

Подробности — в [agent-bridge/README.md](agent-bridge/README.md): инструменты, субагенты, настройки, как устроена панель и ограничения.

## Разработка

Тесты не требуют ключей и не расходуют квоту. Сервер и страница проверяются с подставными CLI (`agent-bridge/tests/fake-codex.mjs` и `agent-bridge/tests/fake-kimi.mjs`).

```bash
cd agent-bridge
node tests/panel.mjs        # сервер
node tests/panel-page.mjs   # страница на модели DOM под Node
node tests/agents.mjs       # субагенты: полный разбор при заданном ZCODE_BUNDLE (путь к zcode.cjs вашей установки ZCode)
```

## Лицензия

[MIT](LICENSE)
