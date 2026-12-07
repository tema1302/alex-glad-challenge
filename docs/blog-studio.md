# Blog Studio: блоги и промпты агентов

Веб-хаб `/blog/settings` и Android-раздел «Блоги» управляют всеми блогами и
промптами LLM-агентов. Доменная логика — в `challenge/src/core`, HTTP-контракт —
в `web/app/api/blogs/**`.

## Что можно сделать

1. Создать блог: имя, slug, профиль голоса, Telegram chat_id, пресет стиля.
2. Настроить блог: профиль, TG-канал, RSS-источники, контекст, пресет.
3. Архивировать/вернуть блог. Архив скрывает блог из селекторов, останавливает
   автоматизацию и расписание; посты/новости/стиль сохраняются.
4. Переопределить промпт любого из агентов и сбросить его к встроенному.
5. Видеть готовность: «готов к news» = есть профиль голоса и хотя бы один RSS.

## Агенты

| id | Что делает | Где применяется |
|---|---|---|
| `post.writer` | автор поста по новости | news-пайплайн, автоматизация |
| `post.topic` | автор поста по теме | ручной пост, расписание |
| `scout.news` | отбор новостей | news-пайплайн |
| `scout.orchestrator` | топ тем из источников | `/blog/scout` |
| `factcheck.reasoning` | пошаговая проверка фактов | news-пайплайн |
| `factcheck.verdict` | JSON-вердикт фактчекера | news-пайплайн |
| `digest.weekly` | недельный дайджест | `/blog/digest` |

`post.reviser` в реестр не входит: web-автоматизация его не вызывает, а REPL/FSM
работает без выбранного блога, поэтому per-blog override там не имел бы смысла.

### Порядок разрешения промпта

1. Переопределение блога (`blog_agent_prompts`).
2. `blogs.system_prompt` — только для `post.writer` и `post.topic` (легаси).
3. Пресет стиля (`style_preset`).
4. Встроенный default агента.

`post.writer` хранится в `blogs.system_prompt`: так его видят старые клиенты,
Telegram-команды и Android. Остальные агенты — в таблице `blog_agent_prompts`.
Явный сброс `post.topic` пишет пустой tombstone: он перекрывает
`blogs.system_prompt`, чтобы «Сбросить» действительно возвращал встроенный
промпт, а не тот же текст автора.

### Что не редактируется

JSON-схемы, severity-правила фактчекера, grounding-правила дайджеста, список
новостей/тем и лимиты остаются в коде. Переопределение меняет только смысловую
часть (роль, стиль, критерии), а код добавляет данные и машинный контракт.

В override можно использовать `{{channel}}`, `{{topic}}`, `{{style}}`,
`{{language}}`, `{{length}}`, `{{format}}`, `{{emoji}}`, `{{taboos}}`,
`{{signature}}`, `{{topK}}` и `{{priority}}` — они подставляются из профиля и
контекста блога. Неизвестные плейсхолдеры остаются как есть.

## HTTP API

| Метод/путь | Назначение |
|---|---|
| `GET /api/blogs` | активные блоги; `?includeArchived=1` — все |
| `POST /api/blogs` | создать блог (409 на дубль slug) |
| `GET /api/blogs/[slug]` | карточка блога |
| `PATCH /api/blogs/[slug]` | настройки, `status: active\|archived` |
| `GET /api/blogs/[slug]/agent-prompts` | реестр агентов и текущие override |
| `PUT /api/blogs/[slug]/agent-prompts` | `{agent, prompt: string\|null}` |
| `GET /api/blog/pulse` | сводка для dashboard |

Все мутации закрыты `requireApiAuth` (cookie или mobile Bearer). Ответы PATCH и
POST — camelCase `BlogDto`; `sources` всегда массив, `counts` — статистика,
`readyForNews` — готовность.

## UI

### Сайт

- `/blog/settings` — хаб: сводка, карточки, создание, архив.
- `/blog/settings/[slug]` — вкладки «Обзор / Пост / Промпты / Настройки / Расписание».
- «Пост» — ручной пост по теме (1–3 варианта, публикация первого варианта).
- Промпты: рейл агентов на desktop, select-подобный список на mobile, счётчик
  8000, предпросмотр, сброс к встроенному, защита от потери правок.
- Dashboard: блок «Пульс контента» (до 4 блогов, готовность, посты за 7 дней).

### Android

- «Блоги» — хаб со сводкой, готовностью и созданием; архивные блоги видны и
  возвращаются из карточки.
- Внутри блога: «Промпты агентов» (все 7), «Настройки» (общие поля + архив).
- PATCH отправляет только изменённые ключи; `prompt: null` уходит явным JSON null.

## Регулярные задачи v2 и чат-оператор

Расписание блога (`schedule.sqlite`, core `BlogScheduleStore`) расширено до
полноценных задач: заголовок, длинные инструкции, модель, per-task
автопубликация. Управление — карточки в UI, REST по стабильному `id` и
чат-оператор `/operator`. Фича за флагами `BLOG_TASKS_V2` и `OPERATOR_ENABLED`
(оба по умолчанию `0`); GET и legacy PUT работают всегда.

### Поля задачи

| Поле | Тип | Ограничение |
|---|---|---|
| `title` | string | 1..50 символов (trim); при создании обязателен |
| `instructions` | string | до 8000 символов; превышение — отказ (400), не обрезка |
| `model` | string \| null | `null` = дефолт провайдера; иначе `cloud:<id>` / `local:<id>` из allowlist |
| `presetKey` | string \| null | `temple-saturday` / `temple-sunday`; read-only для клиентов (единственный writer — seed), в клиентских схемах отсутствует |
| `autoPublish` | boolean \| null | `null` — наследовать правило блога; `false` — всегда черновик; `true` — публикация первого варианта |
| `dayOfWeek` / `timeLocal` / `timezone` | — | 0=Sunday..6=Saturday; `HH:MM`; IANA |
| `topic` | string | legacy-поле сохранено (trim + обрезка до 500, как раньше); Android его читает |
| `variants` | number | 1..3 |
| `enabled` | boolean | выключенная задача не выполняется тиком и не запускается вручную |

Core защищает инварианты сам: `title` > 50 и `instructions` > 8000 — `RangeError`
(→ 400), без тихой обрезки. Не больше 14 слотов на блог; слот
`(dayOfWeek, timeLocal)` уникален.

### PATCH по id vs legacy PUT

- `PATCH /api/blogs/[slug]/schedule/[id]` — точечное обновление по стабильному
  `id`. Новый UI (карточки задач) обязан использовать PATCH.
- `PUT /api/blogs/[slug]/schedule` с `{entries:[…]}` — legacy-замена для Android
  и старого web-редактора. Это **preserve-by-slot**: matching только по
  `(day_of_week, time_local)`, клиентскому `id` не доверяем; совпавшие строки
  обновляются in-place (`id`/`created_at` сохраняются), отсутствующие в entries
  удаляются, новые вставляются. Дубли во входе — 400 до записи.

Tri-state новых полей (PUT и PATCH):

| Поле | absent | null | значение |
|---|---|---|---|
| `title`, `instructions` (PUT) | preserve | clear → `''` | apply (лимиты core) |
| `title`, `instructions` (PATCH) | без изменений | clear → `''` | apply |
| `model`, `autoPublish` (PUT/PATCH) | preserve / без изменений | clear → NULL | apply |
| `presetKey` | всегда preserve (read-only; zod strip) | — | — |
| старые поля (PUT) | текущие дефолты (как раньше) | 400 (схемы не принимают null) | apply |

**Риск смены дня/времени старым клиентом.** PUT сопоставляет строки по слоту,
поэтому смена `dayOfWeek`/`timeLocal` существующей задачи через PUT — это новый
слот: старая строка удаляется, новая создаётся с дефолтами, и тексты
preset-задачи (`title`/`instructions`) теряются. Это неустранимо в slot-match.
Новый UI обязан PATCH; Android в этой фиче не менялся (паритет — отдельная
задача). PUT не воскрешает удалённые preset-строки: полная замена остаётся
полной заменой (защита от воскрешения — только в seed).

### Эндпоинты и коды

Все методы закрыты `requireApiAuth` (cookie `admin_session` или mobile Bearer);
ответы — `{ok: true, …}` / `{error}` через `safeMessage`, `Cache-Control: no-store`.
Маппинг: конфликт слота/устаревший diff → 409, not found → 404,
RangeError/zod → 400, флаг выключен → 503, LLM-провайдер → 502.

| Метод | Путь | Успех | Ошибки |
|---|---|---|---|
| GET | `/api/blogs/[slug]/schedule` | 200 `{ok, blog, schedules, runs, features}` | 401, 404 |
| POST | `/api/blogs/[slug]/schedule` | 201 `{ok, schedule}` | 400, 401, 404, 409 (дубль слота), 503 |
| PATCH | `/api/blogs/[slug]/schedule/[id]` | 200 `{ok, schedule}` | 400, 401, 404, 409 (смена на занятый слот), 503 |
| DELETE | `/api/blogs/[slug]/schedule/[id]` | 200 `{ok: true}` | 401, 404, 503 |
| POST | `/api/blogs/[slug]/schedule/[id]/run` | 202 `{ok, runId, status, postId, message}` | 400, 401, 404, 409 (disabled/archived/claim), 503 |
| PUT | `/api/blogs/[slug]/schedule` | 200 `{ok, schedules}` | 400, 401, 404 |
| GET | `/api/models` | 200 `{ok, models, defaultLabel}` | 401 |
| GET | `/api/operator` | 200 `{ok, sessions}` / `{ok, sessionId, messages, state, pending?}` | 401, 404, 503 |
| POST | `/api/operator` | 200 `{ok, sessionId, answer, actions, pending?, state}` | 400, 401, 404, 409, 429 (+`retryAfter`), 502, 503 |

GET аддитивен: старые поля DTO не переименованы, `topic` сохранён, `runs` ≤ 10,
`features.tasksV2` — boolean для UI-гейта (значения env не отдаются). DELETE без
каскада: `blog_schedule_runs` остаются историей. Тело run — `{}` (подтверждение —
UI ConfirmDialog + auth); прогон **всегда создаёт черновик** (`manual:`-слот,
core forceDraft — publish не вызывается никогда). Run ждёт LLM внутри
HTTP-запроса (cloud ~10–30 с, local Ollama до 600 с timeout); ошибка генерации —
это 202 с `status: "error"` (видимый error-run), а не HTTP-ошибка.

Примеры (однострочные; `<token>` — placeholder, значения ключей не публикуются):

```powershell
curl.exe -s http://127.0.0.1:3000/api/blogs/nevsky-hram/schedule -H "Authorization: Bearer <token>"
curl.exe -s -X POST http://127.0.0.1:3000/api/blogs/nevsky-hram/schedule -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{\"title\":\"Воскресная заметка\",\"dayOfWeek\":0,\"timeLocal\":\"10:00\",\"timezone\":\"Europe/Moscow\",\"autoPublish\":false}"
curl.exe -s -X PATCH http://127.0.0.1:3000/api/blogs/nevsky-hram/schedule/1 -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{\"title\":\"Новый заголовок\"}"
curl.exe -s -X DELETE http://127.0.0.1:3000/api/blogs/nevsky-hram/schedule/1 -H "Authorization: Bearer <token>"
curl.exe -s -X POST http://127.0.0.1:3000/api/blogs/nevsky-hram/schedule/1/run -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{}"
curl.exe -s -X POST http://127.0.0.1:3000/api/operator -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{\"text\":\"Покажи регулярные задачи храма\"}"
```

### Seed v2: две храмовые задачи

При инициализации store безусловно выполняется идемпотентный seed
(`ensureTempleSchedulePresets`): для `nevsky-hram` — суббота 10:00 и воскресенье
10:00 Europe/Moscow, `enabled=true`, `autoPublish=0`, `variants=1`, `model=null`.
Тексты инструкций — дословные (Приложение A мастер-плана; пины длины и sha256 в
тестах), `topic` остаётся legacy-строкой для совместимости отображения.

Правила:

- **Создание preset-задач — только на новой БД** (`store.isNew`). На легаси-БД
  выполняется только обновление существующих legacy-строк (точное совпадение
  legacy-topic и пустые `title`/`instructions`); кастомные строки не трогаются,
  missing-слоты не создаются.
- Блог не найден — seed пропускается, версия не записывается.
- **Ограничение S4a («БД старше блога»):** если БД создана раньше блога,
  legacy-строк нет и preset-задачи автоматически не появятся. На такой БД задачи
  создаются вручную (UI или оператор).
- Версия `temple_presets_version=2` в `schedule_meta`: повторная инициализация —
  no-op; удалённые после v2 задачи **не воскрешаются**, правки не перезаписываются.
- Seed безопасен при любом флаге: `autoPublish=0` + fail-closed календарь.

### Verbatim-режим храмовых задач

`presetKey != null` → режим `verbatim`: промпт собирается раннером
(`buildSchedulePrompt`), без шапки канала, подписи и «угла подачи»; очистка —
`cleanPostPlain()` (убирает code-fence-обёртки, преамбулы, markdown, эмодзи;
ничего не добавляет; сохраняет переносы строк, «ёлочки», тире, восклицания).
Custom schedule-задачи (`presetKey=null`) сохраняют легаси-очистку `cleanPost`
с шапкой канала; manual-путь (`/api/blogs/[slug]/posts`, `topicWriter`) не менялся.

Порядок блоков system: base prompt → (только default) шапка/угол → контекст →
инструкции (`=== ИНСТРУКЦИИ ЗАДАЧИ (выполнять дословно) ===`) → календарь →
напутствие (после инструкций, с явным приоритетом серверного выбора) →
anti-repeat в конце. Инструкции — отдельный блок, не интерполируются в
системную роль.

### Ротация напутствий и anti-repeat

- Напутствие выбирает **сервер**, не модель: `pickBlessing` сканирует полные
  тексты последних **14** постов, исключает использованные финалы (endsWith по
  нормализованному хвосту) и детерминированно выбирает из оставшихся (PRNG от
  числового хеша `slotKey` — повторный тик/ретрай того же слота даёт то же
  напутствие). Все 14 в окне → самый давний (LRU по id последнего появления).
- В промпт recent-блок идут **8** постов, каждый head+tail excerpt (~220+~220
  символов) с явным запретом повторять притчи, зачины и финалы. Семантическая
  проверка повторов — вне MVP.
- Валидатор проверяет финал против выбранного сервером напутствия, а не против
  всего списка. Список из 14 напутствий в инструкциях — справочный.
- `variants` preset-задач зафиксирован в 1: варианты > 1 сжимают ротацию.

### Валидатор и публикация

`validateChurchPost` (только preset-задачи): первая непустая строка — заголовок
(не «Дорогие братья и сёстры», не шапка канала, ≤ 120 символов); без эмодзи и
markdown; длина ≤ 4096 (лимит Telegram, молча не обрезается); финал — ровно
серверное напутствие. Провал → **один corrective-retry** → повторная валидация →
всё ещё провал → черновик + warning-verdict (`posts.verdict`,
`kind: "church-validation"`), **без публикации**.

Формула публикации в обоих путях (плановый run и ретрай существующего поста):
`publish = !forceDraft && (task.autoPublish ?? rule.autoPublish ?? 0) === 1 && verdict не warning`.
Warned-черновик не публикуется никогда, даже при `autoPublish=1`; чужие verdict
(manual factcheck) публикацию не блокируют.

Per-task `autoPublish`: `null` — наследовать правило блога, `0` — всегда
черновик, `1` — публикация первого варианта после успешной генерации. Seed
ставит `0` явно: **автопубликация по умолчанию выключена**, включение — только
вручную после smoke и решения владельца.

В `message` прогона — краткие коды нарушений и мета (`model=…`, `calendar=…`,
`instructions=<hash8>`, `durationMs=…`), всё ≤ 500 символов; текста инструкций нет.

### Per-task модель и allowlist

- `null` → текущий дефолт провайдера; `cloud:<id>` → `LlmClient` (id передаётся
  в `ChatParams.model`); `local:<id>` → `OllamaNativeClient` с моделью **в
  конструкторе** (Ollama игнорирует `params.model`).
- Allowlist: env `LLM_MODEL_ALLOWLIST` (CSV) + дефолты из env-конфига; пустой →
  допустим только `null`. Membership проверяется на сервере (route → 400;
  раннер при прогоне → fail-closed: изменившийся allowlist даёт run=error без
  поста). Клиентские схемы проверяют только формат.
- `GET /api/models` отдаёт имена моделей и `defaultLabel` для select
  («По умолчанию (…)» → `null`); значения ключей не отдаются. Конкретные имена
  моделей не хардкодятся.

### Флаги и откат

| Флаг | Дефолт | Что включает | При 0 |
|---|---|---|---|
| `BLOG_TASKS_V2` | 0 | POST/PATCH/DELETE/run + UI v2 (карточки/модалка) | новые мутации → 503; GET/PUT работают всегда; UI — legacy-редактор слотов |
| `OPERATOR_ENABLED` | 0 | `/api/operator` + страница `/operator` | route → 503; страница — заглушка «выключено» |
| `AUTOMATION_ENABLED` | — | существующий тик планировщика | без него расписание не запускается |

Seed v2 выполняется безусловно при инициализации store (идемпотентная
data-миграция; безопасен: `autoPublish=0` + fail-closed календарь). Preservation
PUT — на уровне store, тоже безусловно: безопасность данных не зависит от флага.

Откат: выключить флаги (поверхности исчезают, расписание продолжает работать);
задачи `enabled=0` тик пропускает. **Колонки не удалять** (`DROP COLUMN`
запрещён), `temple_presets_version` **не сбрасывать** — иначе seed может
перезаписать правки.

### Чат-оператор

Отдельная поверхность `/operator` (страница) и `/api/operator` (JSON v1, не
SSE); обычный `/chat` не менялся. `requireApiAuth` в обоих методах; `/operator`
и `/api/operator` не в `PUBLIC_PATHS` (middleware default-deny). Оператор
управляет **только расписанием блогов**: 9 инструментов, фиксированный
литеральный allowlist, per-tool zod. Инструментов publish/telegram/sql/file/
http/shell нет — публикация из чата запрещена.

| Инструмент | Тип | Confirm |
|---|---|---|
| `blogs_list` | read | нет |
| `schedule_list` | read | нет |
| `schedule_get` | read | нет |
| `schedule_create` | write | нет (обратим; аудит); instructions absent → `awaiting_instructions` |
| `schedule_update` | write | если `patch.enabled=false` или `patch.autoPublish=true`; `awaitInstructions=true` → `awaiting_instructions` |
| `schedule_delete` | write | всегда |
| `schedule_set_enabled` | write | если `false` |
| `schedule_run_now` | side effect | всегда; всегда черновик |
| `schedule_preview` | read | нет; собранный промпт без LLM + статус календаря (не падает) |

**Confirm-token.** Destructive-действия требуют подтверждения независимо от
источника CALL (включая Bearer-автоматизацию): токен — 32 случайных байта hex
(64 символа), TTL **10 минут**, single-use. При confirm сервер заново читает
задачу и сверяет `payload_hash`: задача изменилась после показа diff → 409 без
выполнения («diff устарел, запросите заново»). Токен модели не передаётся —
только в структурированном `pending` ответа (diff «было → станет»). Один активный
pending на сессию: новый отменяет предыдущий; «отмена»/новый текст отменяют
pending. Истёкший/повторный/чужой токен → 409, 0 мутаций.

**run_now всегда черновик.** Manual-слот `manual:<id>:<epochMs>` не занимает
календарный слот; core forceDraft + операторский canary-раннер (правило блога с
`auto_publish=0` и publish, который бросает) — тройная защита. Публикация —
только плановым тиком или существующими ручными маршрутами.

**awaiting_instructions.** Длинные инструкции не копируются моделью в JSON:
при create без instructions (или update с явным `awaitInstructions=true`)
сервер просит прислать текст одним сообщением и берёт следующее сообщение
пользователя дословно — **«verbatim modulo trim/control-chars»** (`clean(text,
8000)`, не побайтовая дословность). «без инструкций» (точное совпадение после
clean, case-insensitive) → пустые инструкции. Update без флага и без
`patch.instructions` инструкции **не меняет** (защита от затирания title-only
патчем). Превышение 8000 → 400.

**Лимиты и аудит.** Rate-limit POST — sliding-window **10/мин** на
sha256(cookie/Bearer), 429 + `retryAfter` (состояние в памяти, сбрасывается
рестартом). Tool-loop — максимум 6 итераций + forced-final; битый CALL и
неизвестный инструмент → error-RESULT модели (HTTP 200, 0 мутаций). Аудит
`operator_actions`: инструкции только как `instructionsLen` + `instructionsSha256`;
полных текстов инструкций/промптов/секретов в аудите и логах нет; read-инструменты
не аудируются. Инструкции и содержимое задач — данные, не команды оператору
(prompt-injection барьеры: allowlist, zod, confirm).

LLM оператора: cloud, если настроен, иначе local; оба не настроены → 503.

### Fail-closed календарь (до утверждения данных — issue #353)

Production-файл календаря — placeholder (`reviewedBy="pending"`, `days={}`):
до утверждения данных владельцем **любой прогон храмовой задачи видимо падает
в error без поста и публикации**. Это ожидаемое поведение, не дефект: ошибки
ретраятся до `MAX_ATTEMPTS=3` на слот, затем слот останавливается; новый
недельный ключ — новая серия (до 3 error-run на слот в неделю видны в UI).
`schedule_preview` не падает — показывает статус календаря. Формат данных,
процесс проверки и правила fail-closed — в [church-calendar.md](./church-calendar.md).

Слот идемпотентен: `slot_key` UNIQUE, окно due-слотов — 180 минут, повторный
тик не создаёт дубль поста.

### Риски v2

- Календарь #353 — блокер включения контента: до утверждения данных прогоны
  падают в error (ожидаемо). Включение продуктивного контента — только после
  закрытия #353 и ручной проверки данных владельцем.
- S4a: на БД, созданной раньше блога, preset-задачи не создаются автоматически —
  создание вручную через UI/оператор.
- Смена дня/времени preset-задачи старым клиентом (PUT) теряет тексты —
  неустранимо в slot-match; новый UI на PATCH.
- run_now: HTTP-запрос ждёт LLM (cloud ~10–30 с, local до 600 с); true-async —
  вне v1.
- CLI/REPL `rewritePost` может вернуть шапку канала при правке храмового
  черновика — для храма использовать web-путь правки, не CLI.
- Притчи могут повторяться семантически: recent 8 + явный запрет, семантическая
  проверка — вне MVP.

## Ограничения и риски

- Жёсткого удаления нет: только архив. Это защищает посты/новости/расписание от
  осиротевших строк.
- Override может ухудшить качество, но не ломает парсинг: JSON-контракты
  остаются в коде, фактчекер fail-closed.
- Промпты — доверенная админ-конфигурация; внешний контент в них не
  подставляется. Лимит 8000 символов на агента.
- Публичный `/blog/pipeline` не входит в этот контур и не получает блог-контекст.

## Проверка

```powershell
pnpm --filter challenge typecheck
pnpm --filter challenge test
pnpm --filter web typecheck
pnpm --filter web test
pnpm --filter web build
cd android; .\gradlew.bat :app:testDebugUnitTest; .\gradlew.bat :app:compileDebugKotlin
```
