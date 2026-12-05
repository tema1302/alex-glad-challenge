# API-контракты web/

Реестр внешних контрактов HTTP API (`web/app/api/*`). Описывает текущее
поведение сервера; источник фактов — код (`challenge/src/core/*` + роуты).
При изменении контракта этот файл обновляется в том же коммите.

Ответы завёрнуты в общий конверт `jsonOk` (`{ ok: true, ... }`,
`web/lib/server/http.ts`); ошибки — через `requireApiAuth` / `withDb`.

## Геймификация: `stats`

Источник: `challenge/src/core/gamification.ts` — интерфейс `GamificationStats`
и `GamificationDb.getStats()`. Оба endpoint'а отдают поля **без преобразования**:

- `GET /api/gamification` → `stats` (`web/app/api/gamification/route.ts`);
- `GET /api/mobile/bootstrap` → `gamification.*` (`web/app/api/mobile/bootstrap/route.ts`;
  там же `achievements` — проекция `{ code, title, description, unlocked }`, без `unlockedAt`).

| Поле | Тип | Семантика |
|---|---|---|
| `xp` | `number` | Накопленный XP; только растёт. |
| `level` | `number` | Текущий уровень: `levelForXp(xp) = floor(sqrt(xp / 100)) + 1`. |
| `levelProgress` | `number` | **ДОЛЯ 0..1** прогресса внутри текущего уровня к следующему. НЕ процент и НЕ 0..100: клиент умножает на 100 сам. |
| `nextLevelXp` | `number` | **АБСОЛЮТНЫЙ XP-порог** следующего уровня: `xpForLevel(level) = 100·level²`. НЕ «сколько осталось» — остаток считается как `nextLevelXp − xp`. |
| `streak` | `number` | Текущая серия дней с активностью; сбрасывается после пропуска дня. |
| `bestStreak` | `number` | Лучшая серия за всё время. |

### Формулы и пример

```
xpForLevel(n) = 100·n²
levelProgress = (xp − xpForLevel(level − 1)) / (xpForLevel(level) − xpForLevel(level − 1))
```

Пример: `xp = 250` → `level = 2`, `levelProgress = (250 − 100) / (400 − 100) = 0.5`,
`nextLevelXp = 400`, до следующего уровня осталось `400 − 250 = 150` XP.

Границы: `levelProgress ∈ [0, 1)` для любого XP; `0` — только в точке
`xp = 100·n²` (ровно порог уровня: level-up). `award()` и `getStats()` используют
одну формулу (общий приватный helper `buildStats`), поэтому `award().stats`
всегда идентичен `getStats()`. Тест-инвариант: `0 <= levelProgress <= 1`
(`challenge/src/core/gamification.test.ts:44`).

### Потребители (обязаны трактовать как долю 0..1)

| Потребитель | Использование |
|---|---|
| Web UI `/gamification` | `web/app/gamification/page.tsx` — `Math.round(levelProgress * 100)` для процентов. |
| Android дашборд | `android/.../ui/screens/dashboard/DashboardScreen.kt` — Double-доля, `coerceIn(0f, 1f)`; контракт в `data/api/ApiModels.kt` (трактовка «доля» закреплена issue #61). |
| TG-бот | `challenge/src/core/tg/bot.ts` — `Math.round(levelProgress * 100)` в сообщении статуса. |

## Мобильный вход: `POST /api/mobile/login`

Источник: `web/app/api/mobile/login/route.ts`. Вход приложения Артель по паролю
рабочего пространства (`WEB_ADMIN_PASSWORD`); адрес сервера пользователь
вводит в приложении при первом входе (как адрес сайта) и он запоминается
на устройстве как последний успешный; пароль в APK не зашивается.
Cookie НЕ выдаётся — наружу только stateless session-токен (тот же
`createSessionValue()`, что у cookie-сессии админа: HMAC, TTL 7 дней).
Rate-limit общий с `/api/auth/login`: 10 неудач / 15 мин, глобальное окно.

Запрос: `{ "password": string }` (zod `loginSchema`).

| Код | Ответ | Условие |
|---|---|---|
| 200 | `{ ok: true, token, expiresAt }`, `Cache-Control: no-store`, без Set-Cookie | пароль верный (окно rate-limit сбрасывается) |
| 400 | `{ ok: false, error }` | невалидное тело |
| 401 | `{ ok: false, error: 'Неверный пароль' }` | неверный пароль (регистрирует неудачу) |
| 429 | `{ ok: false, error }` + `Retry-After: 900` | порог rate-limit |
| 503 | `{ ok: false, error }` | не заданы `WEB_ADMIN_PASSWORD`/`WEB_AUTH_SECRET` |

Токен передаётся как `Authorization: Bearer <token>` и принимается
`isMobileAuthed`/`requireApiAuth` (например, `GET /api/mobile/bootstrap`)
наравне со статическим `MOBILE_API_TOKEN`; сам `MOBILE_API_TOKEN` остаётся
для автоматизации/скриптов. Пароль клиента нигде не сохраняется — только
выданный токен (DataStore на Android).

Отзыва нет: токен живёт до `exp`, инвалидация — только смена
`WEB_AUTH_SECRET`; «выход» на Android удаляет токен только на устройстве.
Bearer-сессия проходит middleware только для `/api/*`; cookie-only
`requireAuth`-роуты (summary, rag/*, blog digest/publish, telegram/publish,
tg/collect) её не принимают. Ошибки 400/401/429/503 также отдают
`Cache-Control: no-store`.

## Проверка

- Инвариант доли: `pnpm --filter challenge test` (`gamification.test.ts`).
- Типы роутов: `pnpm --filter web typecheck`.

## Blog Studio: блоги и промпты агентов

Источник: `web/app/api/blogs/**`, `web/app/api/blog/pulse/route.ts`,
`challenge/src/core/db.ts`, `challenge/src/core/blogAgentPrompts.ts`.
Полное описание — `docs/blog-studio.md`.

### `GET /api/blogs`

Активные блоги по умолчанию; `?includeArchived=1` — вместе с архивом. Ответ
`{ blogs: BlogDto[], profiles: string[] }`, `Cache-Control: no-store`.

`BlogDto` (camelCase, единый маппер `toBlogDto`):

| Поле | Тип | Семантика |
|---|---|---|
| `id`, `slug`, `name` | `number/string/string` | slug стабилен после создания |
| `profile`, `hasProfile` | `string \| null`, `boolean` | профиль голоса существует |
| `tgChatId`, `tgChatIdSet` | `string \| null`, `boolean` | пусто = общий канал |
| `stylePreset` | `'default' \| 'antonov'` | пресет стиля |
| `sources`, `sourcesCount` | `string[]`, `number` | RSS-источники |
| `status`, `archivedAt` | `'active' \| 'archived'`, `string \| null` | архив |
| `systemPrompt`, `contextPrompt` | `string \| null` | легаси-промпты |
| `counts` | `{ posts, news, styleSamples, postsLast7Days, lastPostAt }` | статистика |
| `lastPostAt`, `agentPromptsCount` | `string \| null`, `number` | активность/override |
| `readyForNews` | `boolean` | `hasProfile && sourcesCount > 0` |

### `POST /api/blogs`

`requireApiAuth` (cookie/Bearer). Тело `blogCreateSchema`:
`slug` `^[a-z0-9]+(?:-[a-z0-9]+)*$` 2–64, `name` 1–120, `profile?`,
`tgChatId?`, `stylePreset?`, `sources?` (≤20 http(s)). Ответы: `201 {ok, blog}`,
`400` — валидация/неизвестный профиль, `409` — дубль slug, `401` — нет auth.

### `PATCH /api/blogs/[slug]`

`requireApiAuth`. Поля `blogPatchSchema`: `name?`, `profile?`, `tgChatId?`,
`stylePreset?`, `status?('active'|'archived')`, `systemPrompt?`, `contextPrompt?`,
`sources?`. Пустая строка промпта = `null`; `sources: []` = сброс на дефолтные
фиды. Ответ `{ok, blog: BlogDto}`; `404` — неизвестный slug.

### `GET /api/blogs/[slug]/agent-prompts`

`requireApiAuth`, `Cache-Control: no-store`. Ответ:

```json
{
  "blog": { "slug": "main", "name": "Главный" },
  "customCount": 1,
  "prompts": [{
    "agent": "factcheck.verdict",
    "label": "Фактчекер: вердикт",
    "description": "...",
    "group": "quality",
    "defaultPrompt": "...",
    "prompt": "кастомный или null",
    "effectivePrompt": "...",
    "source": "blog | legacy-blog-system | preset | default",
    "isOverridden": true,
    "updatedAt": "2026-11-10 12:00:00",
    "maxLength": 8000,
    "editableScope": "..."
  }]
}
```

Порядок разрешения: `blog_agent_prompts` → `blogs.system_prompt` (только
`post.writer`/`post.topic`) → `style_preset` → встроенный default.

### `PUT /api/blogs/[slug]/agent-prompts`

`requireApiAuth`. Тело `{ agent: BlogAgentId, prompt: string | null }`;
`null`/пустая строка сбрасывают override. `post.writer` пишется в
`blogs.system_prompt` (легаси-совместимость), остальные — в
`blog_agent_prompts`. Ответ `{ok, blog, customCount, prompt: <элемент реестра>}`.
Сброс `post.topic` при заданном `system_prompt` пишет пустой tombstone, чтобы
не подхватить legacy-промпт автора.
`400` — неизвестный агент/длина >8000, `404` — неизвестный блог, `401` — нет auth.

### `GET/PUT /api/blogs/[slug]/schedule`

`requireApiAuth`, `Cache-Control: no-store`. Недельные слоты: `id`, день 0..6
(0=Sunday), `timeLocal` HH:MM, IANA `timezone`, `topic`, `variants` 1..3,
`autoPublish: boolean | null` (`null` = наследовать `automation_rules.auto_publish`),
`angle: 'human'|'short'|'reflection'|null` (стартовый угол, `null` = auto),
`enabled`. PUT — полная замена `{entries:[...]}` (≤14); отсутствие
`autoPublish`/`angle` у старого клиента сохраняет прежние значения слота по
`(dayOfWeek,timeLocal)`, а строка обновляется на месте (id и `created_at`
стабильны). Смена `timeLocal`/`dayOfWeek` создаёт новый слот: occurrence,
начавшийся до его `created_at`, не догоняется — новое время действует со
следующего запуска. Для мобильного сброса `autoPublish` в inherit используется
`autoPublishMode: 'inherit'|'draft'|'publish'` (JSON null не отправляется при
`explicitNulls=false`); `angle: ""` = auto.
GET также отдаёт `runs` этого блога. `runs[].status`:
`running | success | error | missed`; `missed` — окно 180 минут истекло без
запуска, `attempts=0`, `postId=null`, `message` объясняет слот. Ошибка
ретраится с backoff 5/15 минут; если следующий retry не успевает до конца
окна, запись остаётся терминальным `error` (попытка была, missed не пишется).
`400` — валидация/дубль, `404` — блог, `401` — нет auth.

### `GET/POST/DELETE /api/blogs/[slug]/one-off-posts`

Разовые праздничные посты на конкретную дату. `requireApiAuth`, no-store.

- `GET` → `{ok, blog, oneOffs, runs}`; `oneOff` = `{id, runDate, timeLocal,
  timezone, topic, comment, variants, autoPublish, angle, enabled, createdAt, updatedAt}`.
  `runs[].status` тот же: `running | success | error | missed`; `runs` — до 100
  последних записей, чтобы UI находил последний запуск каждого one-off.
- `POST` `{runDate:'YYYY-MM-DD', timeLocal:'HH:MM', timezone?, topic, comment?,
  variants?, autoPublish?, angle?}` → `201 {ok, oneOff}`. `autoPublish` по
  умолчанию `true`; `angle` — `human|short|reflection` или `null`/`''` (auto).
  Прошлая дата/время старше окна 3 ч и дубль `(runDate,timeLocal)` —
  `400/409`; архивный блог — `400`.
- `DELETE ?id=N` → `{ok, deleted}`; опубликованный (`success`) или выполняющийся
  (`running`) пост удалить нельзя (`400`); неудачную (`error`) попытку можно
  отменить. `404` — нет поста/блога.

### `GET /api/blog/pulse`

`requireApiAuth`, `Cache-Control: no-store`. Только активные блоги.

```json
{
  "generatedAt": "2026-11-10T12:00:00.000Z",
  "totals": { "blogs": 2, "active": 2, "needsAttention": 1, "posts": 6, "postsLast7Days": 3, "customPrompts": 2 },
  "blogs": [{
    "id": 1, "slug": "main", "name": "Главный",
    "hasProfile": true, "sourcesCount": 1, "readyForNews": true,
    "counts": { "posts": 4, "news": 5, "styleSamples": 1, "postsLast7Days": 3, "lastPostAt": "..." },
    "lastPostAt": "...", "agentPromptsCount": 2
  }]
}
```

### `POST /api/automation`

`requireApiAuth`; тело обязано содержать `action: 'configure' | 'run'`.
Отсутствующий или неизвестный `action` → `400 { error }`, где `error` —
`action: ожидается "configure" или "run"`; чужая схема не «примеряет» тело и
не маскирует ошибку configure сообщением про `run`.

- `configure` (`automationConfigureSchema`): `blogId`, опциональные `enabled`,
  `intervalMinutes` (≥5), `autoPublish`. Ответ `{ok:true}`; `400` — валидация
  или архивный блог.
- `run` (`automationRunSchema`): `blogId`. Ответ `{ok, status, message, postId}`
  (`postId` — id вставленного ПОСТА, не новости). `status:'skipped'` — прогон
  уже выполняется: web и TG-бот защищены DB-арендой `automation_leases`
  (15 минут); skipped не начисляет gamification и не шлёт уведомление об
  ошибке. `500` — ошибка прогона, текст без секретов.

`GET /api/automation` отдаёт `rules`, `runs` и аддитивный `schedulerEnabled`
(флаг `AUTOMATION_ENABLED`).

### `POST /api/blog/scout` (SSE)

Источник: `web/app/api/blog/scout/route.ts`, `scoutOptsSchema` из
`web/lib/shared/forms.ts`, события — `web/lib/shared/sse.ts`. Закрыт
middleware (cookie админа или mobile Bearer): без auth — `401` JSON. Успех —
`text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`.

Тело:

| Поле | Тип | Семантика |
|---|---|---|
| `hours`, `topK`, `query` | `number`, `number`, `string` | окно RSS/форумов 1..168, размер топа 1..10, запрос оркестратору ≤500 |
| `enableTelegram`, `enableForum` | `boolean` | TG по умолчанию выкл (MTProto/`TG_SESSION`), форумы вкл |
| `enableTwitter` | `boolean` | X-агент opt-in; пустой `twitterHandles` → `400` до SSE |
| `twitterHandles` | `string[]` | handles без `@`, regex `^[A-Za-z0-9_]{1,15}$`, максимум 5 |
| `twitterRefresh` | `boolean` | default `true`; live-refresh таймлайнов перед прогоном |
| `twitterRanking` | `'popularity' \| 'authorHype'` | default web-route — `authorHype`; core/CLI default — `popularity` |
| `twitterWindowDays` | `number` | `1..30`; default `3` только при `twitterRanking: 'authorHype'`. При `popularity` поле не задаётся — окно выводится из `hours` (как раньше); окно кандидатов и baseline |
| `llm`, `blog` | `'local' \| 'cloud'`, `string` | LLM и slug блога; неизвестный/архивный блог → `400` |

`twitterHandles` — до 5 handles без `@`, regex `^[A-Za-z0-9_]{1,15}$`.
Старый API-вызов с `@` (`['@markrstats']`) теперь получает `400`: схема не
снимает `@`. Это breaking для API-клиентов, но не для UI: Twitter-поля раньше
не были доступны в web/Android, поэтому существующие клиенты их не слали.

Порядок SSE: `start → twitter? → sources → done/error`. При
`enableTwitter && twitterRefresh && handles.length > 0` route после `start`
шлёт `stage twitter` и тянет таймлайны FxTwitter v2
(`/2/profile/{handle}/statuses`, до 20 постов на handle, concurrency 2) —
это единственный сетевой шаг X вне `withDb`, HTTP не держит сериализованную
SQLite-очередь. После refresh (или сразу, если он не запускался) route шлёт
`stage sources`, затем в одном `withDb` сохраняет таймлайны
(`persistTwitterTimelines`) и запускает `runSourceAgents`: сбор RSS/форумов/TG
и LLM-оркестратор по-прежнему идут внутри этого `withDb` (pre-existing
поведение — вне очереди только refresh X). Ошибка отдельного handle попадает
в `error` twitter-агента и не роняет стрим.

| Событие | Поля |
|---|---|
| `stage` | `step: 'start' \| 'twitter' \| 'sources'`; `twitter` — только при refresh X, `sources` — старт сбора источников и оркестратора |
| `done` | `ranked[]`: `title/source/hypeScore/hypeReason/orchestratorScore/orchestratorReason/url`; `agents[]` |
| `error` | `message` без секретов; фатальная ошибка стрима |

`done.agents[]` — по каждому source-агенту: `agent`, `count` (все кандидаты
агента), `error` и `topics` (первые 10 кандидатов `title/url/source`; `url` —
только http(s) или `null`). Если кандидатов больше, UI пишет «показаны первые
N». Partial failure источников — это `agents[].error`, а не `error`-событие.
`authorHype`: кандидат — пост с views строго выше среднего по этому блогеру за
окно, при минимум 2 постах в baseline; 0 views хайпом не считается.
`popularity` остаётся для CLI и обратной совместимости.

### Архивный блог

`news`, `scout`, `blogs/[slug]/posts`, `digest/generate`, `blog/posts/[id]/publish`,
`blogs/[slug]/one-off-posts` и Telegram-команды `/пост`/`/отложить`
возвращают/сообщают ошибку «блог в архиве». Архив — полная пауза: due-слоты
архивного блога не claim-ятся и не пишут error; missed-scan их пропускает.
При archive/unarchive фиксируется boundary: слоты и one-off, существовавшие до
него, после возврата не догоняются; созданные после — работают. Чтение
постов/новостей остаётся доступным.

### Blog-scoped публикация и конвейер

- `POST /api/telegram/publish` принимает опциональный `blog: slug`: сервер сам
  резолвит `blogs.tg_chat_id` и отправляет в канал блога (chat_id из тела
  запроса не принимается); архивный блог или блог без канала — 400.
- `/blog/pipeline` получает опциональный `blog` (slug): полный конвейер идёт по
  RSS и голосу выбранного блога; без `blog` — легаси (стандартные источники и
  голос канала).
- `/api/automation` (GET) отдаёт аддитивно `schedulerEnabled` — флаг
  `AUTOMATION_ENABLED`; `run`-ответ и `runs[].postId` — id вставленного ПОСТА
  (не новости). Интервальная автопубликация идёт через outbox (`source='blog'`).
  Аренда `automation_leases` и `status:'skipped'` описаны в
  `POST /api/automation` выше.
- `POST /api/blog/posts/[id]/publish` принимает `{force?: boolean}`: auth +
  rate-limit 10/мин на сессию. `force` нужен для осознанного повтора после
  `409 ambiguous`; уже успешный claim он не обходит (`200 {deduped:true}`).
