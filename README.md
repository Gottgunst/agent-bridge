# Codex Bridge

[English](README.en.md) · **Русский**

Плагин [ZCode](https://zcode.ai), который поручает Codex планирование, ревью и исполнение кода. Работает через установленный Codex CLI и ваш вход в ChatGPT — ключи OpenAI API не нужны.

> A ZCode plugin that delegates planning, code review, execution and a review-plus-fix loop to Codex CLI through your ChatGPT login (no API keys). Ships a live session panel, editable model defaults and four subagents that run Codex work in the background.

## Возможности

- **План, ревью и исполнение** — Codex читает проект или меняет файлы в отдельном рабочем дереве git (`codex/…`); уточнение плана и продолжение исполнения через `thread_id`.
- **Ревью с исправлением** — Codex находит замечания, проверяются по коду, подтверждённые он же правит в каталоге проекта; без автокоммита.
- **Панель сессии** — квота плана ChatGPT с таймерами, модели по умолчанию выпадающими списками, задания живьём: остановка, раскрытие и копирование результата.
- **Субагенты** — `codex-reviewer`, `codex-planner`, `codex-runner`, `codex-fixer` уходят в фон и возвращают готовый отчёт; ревьюер проверяет замечания по коду.
- **Без расхода квоты на сводку** — `codex_status`, `codex_usage`, `codex_defaults` и панель читают Codex через `app-server` и не тратят окна плана.

![Панель Codex Bridge в ZCode: квота плана, модели по умолчанию, задания сессии](docs/screenshots/panel.png)

*Панель рядом с сессией (тёмная тема ZCode): квота плана с таймерами, выбор моделей и усилий с указанием источника, подсказка по командам.*

## Установка

Нужны: [ZCode](https://zcode.ai), [Codex CLI](https://github.com/openai/codex) с выполненным `codex login` (подписка ChatGPT).

1. Settings → Plugins → **Marketplace Sources** → добавить источник: URL этого репозитория (или локальный путь к нему).
2. Marketplace → Personal → **Codex Bridge** → Install.
3. Начните новую сессию — появятся команды `/codex`, `/codex-plan`, `/codex-review`, `/codex-run`, `/codex-sub-*` и панель.

## Быстрый старт

- `/codex-review незакоммиченные изменения, проверь обработку ошибок` — ревью Codex с проверкой замечаний по коду.
- `/codex-fix …` — ревью и исправление: Codex правит подтверждённые замечания, правки остаются незакоммиченными.
- `/codex-plan добавить оплату` — план; `/codex-run добавить скидки` — исполнение в рабочем дереве.
- `/codex-sub-review …`, `/codex-sub-fix …` — то же через субагента: задание уходит в фон, отчёт приходит готовым.
- `/codex` — сводка без расхода квоты: настройки, модели, остаток плана, задания.

Подробности — в [codex-bridge/README.md](codex-bridge/README.md): инструменты, субагенты, настройки, как устроена панель и ограничения.

## Разработка

Тесты не требуют ключей и не расходуют квоту: сервер и страница проверяются против подставного Codex (`codex-bridge/tests/fake-codex.mjs`).

```bash
cd codex-bridge
node tests/panel.mjs        # сервер: 46 проверок
node tests/panel-page.mjs   # страница: 61 проверка на модели DOM под Node
node tests/agents.mjs       # субагенты: 41 проверка; полный разбор — при заданном ZCODE_BUNDLE (путь к zcode.cjs вашей установки ZCode)
```

## Лицензия

[MIT](LICENSE)
