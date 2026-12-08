# Backlog: аудит продукта web + Android (2026-12-06)

Источник: 10 экспертов-субагентов (5 web, 5 android), профиль
`business-feature`, loop `run-2026-12-06`. Закрытые P1 — в `CHANGELOG.md`
(2026-12-06). Здесь — всё, что осознанно не вошло в тот прогон.

Трекер: GitHub issues (`tema1302/alex-glad-challenge`), метки `P0`–`P3`,
`loop-run`, `epic`/`story`, milestone `run-2026-12-06`. Issues созданы
2026-12-06: story **#253–#292** (`B1`–`B40` по порядку), эпик **#293**.
`gh` 2.45.0; для повторного прогона нужен `GH_TOKEN` с правом `issues:write`
(токен в репозиторий и файлы не пишется).

Приоритеты: P0 — инцидент/утечка/даун; P1 — основной путь сломан;
P2 — боковой дефект/UX/безопасность; P3 — косметика/долг.

## Статус выполнения (2026-12-06, второй прогон)

Закрыты: B1–B7, B9–B11, B13–B17, B19–B32, B34–B40. Частично:
**B8** — инфраструктура приватной release-подписи готова, ключ `ARTEL_RELEASE_*`
не передан (release пока debug-подпись, доставлять нельзя);
**B12** — CI/nightly добавлены, зелёный e2e-baseline проверяется ночным прогоном;
**B18** — R8/shrink/lint/подпись сделаны, `material-icons-extended` не убран
(debug-APK по размеру не уменьшился);
**B33** — убраны двойные insets, строки в `strings.xml` не вынесены.
Детали и проверки — запись в `CHANGELOG.md` от 2026-12-06.

---

## P1 — требуют решения или отдельного срока

### B1. `versionCode` немонотонен (Android, релиз)
- **Evidence:** `android/app/build.gradle.kts:20-22` — `git rev-list --count HEAD`,
  fallback `3`.
- **Почему:** сборка с ветки позади `main`, shallow-клон или без git даёт меньший
  `versionCode` → `INSTALL_FAILED_VERSION_DOWNGRADE` при обновлении APK из
  Telegram; `versionName` при этом врёт.
- **Варианты:** 1) монотонный счётчик с сохранением максимума (файл/тег);
  2) `git log -1 --format=%ct` (epoch seconds); 3) запретить сборку без git.
- **Блокер:** формула закреплена в `AGENTS.md` §14 — менять только с решением
  владельца.
- **Acceptance:** два прогона сборки из разных веток дают неубывающий
  `versionCode`; обновление поверх предыдущего APK проходит.

### B2. `withDb` держит глобальный mutex на время LLM/эмбеддингов (web)
- **Evidence:** `web/lib/server/db.ts:101-112`,
  `web/app/api/rag/query/route.ts:74-82`,
  `web/lib/server/rag-chat-adapter.ts:190-199`,
  `web/app/api/demo/rag/route.ts:157-159`,
  `web/app/api/rag/index/route.ts:51-53`,
  `web/app/api/blog/news/route.ts:108-129`.
- **Почему:** пока стримится ответ/идут эмбеддинги (до 45–300 с), все DB-роуты
  стоят в очереди; публичный `/api/demo/rag` = availability-DoS. Вложенный
  `withDb` — вечный дедлок, защиты нет.
- **Варианты:** 1) держать mutex только на синхронном retrieval/записи;
  2) отдельные очереди по файлам БД; 3) fail-fast на реентрантность через
  `AsyncLocalStorage`; 4) семафор «1–2 RAG в полёте».
- **Acceptance:** unit-тест «вложенный withDb не виснет»; RAG-запрос не
  блокирует `/dashboard`; публичный demo-rag не держит mutex на LLM.

---

## P2 — безопасность

### B3. Path traversal в имени профиля
- **Evidence:** `challenge/src/core/profile.ts:81,109-127`,
  `web/lib/shared/forms.ts:88-95` (только `max(100)`), вызовы
  `web/lib/server/chat-mutations.ts:205-283`.
- **Почему:** имя `../../x` читает/перезаписывает/удаляет произвольный `*.json`.
- **Варианты:** zod-regex `^[\p{L}\p{N}_-]{1,64}$` + `realpath`-проверка
  префикса каталога в core.
- **Acceptance:** `profileNew`/`profileDelete` с `../` → 400; тест на core.

### B4. SSRF в исходящих webhooks
- **Evidence:** `challenge/src/core/webhooks.ts:69-85,189`
  (`127.0.0.1`, RFC1918, `*.internal`, DNS не блокируются; raw `fetch`).
- **Почему:** админ/украденная сессия стучится во внутреннюю сеть и метаданные.
- **Варианты:** allowlist схем + запрет loopback/private/link-local с повторной
  проверкой после DNS-резолва; отправка через `netFetch`.
- **Acceptance:** webhook на `127.0.0.1`, `10.0.0.1`, `localhost` отклоняется;
  тест на resolver.

### B5. Cookie сессии без `Secure`/`__Host-`, CSRF только на `SameSite=Lax`
- **Evidence:** `web/app/api/auth/login/route.ts:68-73`,
  `web/app/api/settings/route.ts:63-68`.
- **Почему:** на прод-прокси cookie может уехать по HTTP; нет `Origin`-проверки.
- **Варианты:** `secure: NODE_ENV==='production'` + `__Host-`; проверка
  `Origin`/`Sec-Fetch-Site` для мутирующих `/api/*`.
- **Acceptance:** в prod cookie `Secure`; POST с чужим `Origin` → 403.

### B6. Нет лимита тела до `req.json()`/`formData()` на публичных роутах
- **Evidence:** `web/app/api/demo/rag/route.ts:125`,
  `web/app/api/jira/generate/route.ts:111`,
  `web/app/api/style/rewrite/route.ts:105`,
  `web/app/api/rag/notes/route.ts:44-55` (контраст:
  `integrations/inbound/[id]/route.ts:162-188`, кап 64 KiB).
- **Почему:** гигабайтное тело = memory/CPU DoS до zod.
- **Варианты:** общий `readCappedJson(req, maxBytes)` + precheck
  `content-length`.
- **Acceptance:** тело > лимита → 413 без полного парсинга.

### B7. Android: Bearer-токен в открытом DataStore
- **Evidence:** `android/.../data/CredentialsStore.kt:43-51`,
  `android/.../di/AppContainer.kt:14-16`.
- **Почему:** токен = доступ ко всему workspace; читается при root/ADB/бэкапе.
- **Варианты:** AES-GCM ключом Android Keystore; либо EncryptedSharedPreferences;
  сократить TTL/серверная ревокация.
- **Acceptance:** в файле DataStore нет открытого токена; логин/логаут работают.

### B8. Android: публичная debug-подпись как основной клиент
- **Evidence:** `android/app/build.gradle.kts:38-45`,
  `android/keystore/README.md:3-12`.
- **Почему:** `debug.jks` и пароль в репозитории — любой может подписать
  «обновление» того же package.
- **Варианты:** internal-release с приватным ключом вне репо; debug оставить
  только для разработки.
- **Acceptance:** доставляемый APK подписан не публичным debug-ключом.

### B9. Android: cleartext + дефолт `http://`
- **Evidence:** `CredentialsStore.kt:25-31`,
  `android/app/src/debug/res/xml/network_security_config.xml:4`,
  `ConnectScreen.kt:106-114`.
- **Почему:** адрес без схемы → пароль и токен по открытому HTTP в debug-сборке.
- **Варианты:** требовать `https://`; `http://` только для localhost/
  `10.0.2.2` либо с явным предупреждением; сузить debug network config.
- **Acceptance:** ввод без схемы в release даёт понятную ошибку, а не cleartext.

### B10. `inboundEventSchema.href` без проверки схемы
- **Evidence:** `web/lib/shared/forms.ts:828-832`,
  `challenge/src/core/inboundWebhooks.ts:110-117`.
- **Почему:** `javascript:` уже хранится в БД; рендер ссылкой включит XSS.
  Сейчас смягчено `safeNotificationHref` на рендере (2026-12-06).
- **Варианты:** `.url()` + allowlist `http/https` на входе.
- **Acceptance:** хук с `javascript:` → 400.

### B11. Глобальный login-lockout = DoS владельца
- **Evidence:** `web/lib/server/loginRateLimit.ts:1-33` (10 попыток / 15 мин,
  общий на `/api/auth/login` и `/api/mobile/login`).
- **Почему:** внешний бот закрывает вход владельцу.
- **Варианты:** per-IP + глобальный предохранитель с высоким порогом;
  экспоненциальная задержка вместо полного lockout.
- **Acceptance:** перебор с одного IP не блокирует вход с другого.

---

## P2 — надёжность и тесты

### B12. E2E-сьют красный, CI не запускает web/android тесты
- **Evidence:** `web/test-results/.last-run.json` (11 failed),
  `.github/workflows/pr-review.yml:15-61` (только pr-review);
  `android/README.md:90-100` без `:app:testDebugUnitTest`.
- **Почему:** регрессии не гейтят PR; красный `main` никого не остановит.
- **Варианты:** job `web typecheck + vitest`; Android job
  `testDebugUnitTest lintDebug assembleDebug`; e2e nightly с моками LLM.
- **Acceptance:** PR без зелёных тестов не мержится; e2e имеет зелёный baseline.

### B13. 10 SSE-роутов без `cancel()` и guard «стрим закрыт»
- **Evidence:** `web/app/api/rag/query/route.ts:52-110`,
  `web/app/api/chat/[sessionId]/route.ts:36-52` (+8 файлов).
- **Почему:** после отмены клиентом `controller.enqueue` бросает, `catch`
  снова пишет в закрытый стрим.
- **Варианты:** общий `sseStream` helper с флагом closed + `cancel`; тест
  отмены reader'а.
- **Acceptance:** `reader.cancel()` не даёт unhandled rejection; генератор
  освобождается.

### B14. Android: DataStore без обработки ошибок
- **Evidence:** `CredentialsStore.kt:43-65` (нет `corruptionHandler`/`.catch`),
  `AppViewModel.kt:26-29`.
- **Почему:** `CorruptionException`/`IOException` → падение на старте.
- **Варианты:** `.catch { emit(emptyPreferences()) }`,
  `ReplaceFileCorruptionHandler`, `runCatching` вокруг записей.
- **Acceptance:** повреждённый файл настроек открывает экран входа, не крашит.

### B15. Android: общий слот отмены SSE на все экраны
- **Evidence:** `ArtelRepository.kt:391-403,429,454-456,495,520-522`.
- **Почему:** «Остановить» в одном экране гасит чужой стрим; поздняя отмена
  задевает новый.
- **Варианты:** возвращать handle (`Call`/`Job`) из стрима; проверять
  `call.isCanceled()` локально.
- **Acceptance:** два параллельных стрима отменяются независимо; тест с
  MockWebServer.

### B16. Android: нет тестов async/credential-слоя и UI
- **Evidence:** `android/app/build.gradle.kts:101` (только JUnit), нет
  `coroutines-test`, MockWebServer, Robolectric, `src/androidTest`.
- **Почему:** 207 тестов покрывают DTO/парсеры, но не гонки 401/отмены/стримов.
- **Варианты:** `kotlinx-coroutines-test` + MockWebServer + Robolectric; затем
  Compose UI-тест login → dashboard, 401 → logout, поворот формы.
- **Acceptance:** есть тест на `call`/`sseStream`/`clearTokenIf` и навигацию.

### B17. Android: кэш переживает logout/смену сервера
- **Evidence:** `ArtelRepository.kt:166-181`, `SettingsScreen.kt:65-70`,
  `CredentialsStore.kt:67-73`.
- **Почему:** после входа на другой сервер экраны показывают старые данные.
- **Варианты:** `invalidateAll()` при смене credentials; per-session cache.
- **Acceptance:** после logout кэш пуст; после смены сервера — данные нового.

### B18. Android: `versionCode`/APK-профиль (см. B1) и раздутый APK
- **Evidence:** `android/app/build.gradle.kts:47-55,88,97`;
  `material-icons-extended` (19.7 МБ, 18 dex), release без signing/minify,
  lint `abortOnError=false`.
- **Почему:** хуже старт/установка; release непригоден; lint не гейт.
- **Варианты:** убрать extended/нужные иконки как vector; release signing +
  R8 + shrinkResources; включить lint-гейт; удалить `okhttp-logging`.
- **Acceptance:** debug APK меньше; `assembleRelease` устанавливается; lint
  валит сборку на ошибке.

### B19. Индекс `web_messages(session_id)` + LIMIT истории
- **Evidence:** `web/lib/server/web-session-store.ts:86-92,166-216`.
- **Почему:** каждый ход/список сканирует таблицу; коррелированный COUNT =
  O(сессии × сообщения).
- **Варианты:** `CREATE INDEX IF NOT EXISTS`; оконный LIMIT; кэш среза.
- **Acceptance:** EXPLAIN показывает index scan; /chat не деградирует на
  длинной истории.

### B20. N+1 в пульсе блогов
- **Evidence:** `web/lib/server/blogs.ts:131-184`,
  `challenge/src/core/db.ts:378-380`.
- **Почему:** 6N+ запросов на `/dashboard` и `/blog` под тем же mutex.
- **Варианты:** агрегатный SELECT с GROUP BY; join outbox; короткий кэш.
- **Acceptance:** число запросов не растёт линейно с числом блогов.

---

## P2/P3 — UX и продукт

### B21. Web: ошибки отправки в чатах стирают ввод
- **Evidence:** `web/app/chat/[sessionId]/page.tsx:142,160-165`,
  `web/app/rag/chat/[dialogChatId]/page.tsx:177,200-205`,
  `web/app/joker/page.tsx:133,151-159`.
- **Варианты:** вернуть текст в input; кнопка «Повторить» с payload.
- **Acceptance:** при 500 текст остаётся, повтор отправляет его же.

### B22. Web: панели чата при сбое вечно «загрузка…»
- **Evidence:** `web/app/chat/[sessionId]/panels/usePanelView.ts:20-29`,
  `MemoryPanel.tsx:29`.
- **Варианты:** статус loading/error из хука + retry.

### B23. Web: `/gamification`, `/calendar` — нет loading/error
- **Evidence:** `web/app/gamification/page.tsx:24-34`,
  `web/app/calendar/page.tsx:27,60` (исправлено для notifications/summary/
  projects 2026-12-06 — остались эти два).
- **Варианты:** общий хук загрузки списка.

### B24. Web a11y: Tabs, палитра, MobileNav, BranchesPanel, skip-link
- **Evidence:** `web/app/components/ui/Tabs.tsx:23-44`,
  `CommandPalette.tsx:34-105`, `MobileNav.tsx:25-47`,
  `chat/[sessionId]/panels/BranchesPanel.tsx:25-43`,
  `web/app/layout.tsx:66-98`, `web/app/projects/page.tsx:110-149`.
- **Варианты:** focus-trap + возврат фокуса, `aria-controls`/tabpanel,
  roving tabindex, label у полей, skip-link.

### B25. Web: сырые enum/ISO и внутренние команды в UI
- **Evidence:** `web/app/mcp/todos/page.tsx:38,219`,
  `web/app/telegram/publish/TgComposer.tsx:381-389`,
  `web/app/chat/[sessionId]/panels/MemoryPanel.tsx:53-94`,
  `web/app/course/page.tsx:60-69`, `web/app/evolute/page.tsx:48`.
- **Варианты:** словари лейблов, общий `formatDate`, команды — в details «для
  разработчика».

### B26. Web: гостевая навигация и футер-стена ссылок
- **Evidence:** `web/app/layout.tsx:90-92`, `web/app/components/Nav.tsx:68-78`,
  `web/app/page.tsx:103-115`, `Footer.tsx:33-38`.
- **Варианты:** гостевой футер/ссылки; сгруппировать админский футер.

### B27. Web: env-граница размазана
- **Evidence:** `web/lib/server/local-model-switch.ts:22-23`,
  `web/instrumentation.ts:13`, `web/app/layout.tsx:46`,
  `web/app/robots.ts:8`, `web/app/sitemap.ts:7`, `web/middleware.ts:113`.
- **Варианты:** accessor'ы в `web/lib/server/env.ts`; `instrumentation` через
  `isAutomationSchedulerEnabled()`.

### B28. Web: `challenge.ts` реэкспортирует секреты
- **Evidence:** `web/lib/server/challenge.ts:239`,
  `web/app/api/calendar/sync/route.ts:9,19` vs
  `web/lib/server/env.ts:155`.
- **Варианты:** убрать env-реэкспорты; calendar-route берёт конфиг из `env.ts`.

### B29. Web: fire-and-forget `deliverEvent` без `.catch()`
- **Evidence:** `web/app/api/telegram/publish/route.ts:89`,
  `challenge/src/core/webhooks.ts:172-201`, два handle к `webhooks.sqlite`
  (`web/lib/server/db.ts:86-94`).
- **Варианты:** `.catch()` + один handle; очередь доставки.

### B30. Web: zod-схемы локально в route вместо `forms.ts`
- **Evidence:** `web/app/api/joke/session/route.ts:40-46`,
  `web/app/api/todos/[id]/route.ts:13-15`,
  `web/app/api/evolute/agent/route.ts:30-38`.
- **Варианты:** перенести в `forms.ts`.

### B31. Android: `remember` вместо `rememberSaveable` (черновики)
- **Evidence:** 162 `remember` vs 4 `rememberSaveable`;
  `ChatScreen.kt:197-199`, `TgScreens.kt:561`, `BlogScreens.kt:231,465`.
- **Варианты:** `rememberSaveable`/`SavedStateHandle` для длинных текстов.

### B32. Android: нет pull-to-refresh, ошибка обновления скрыта
- **Evidence:** `DashboardScreen.kt:109-118,382-387`; `PullToRefresh` в
  проекте отсутствует.
- **Варианты:** `PullToRefreshBox` + плашка «показаны старые данные».

### B33. Android: единый top bar/Scaffold, строки в ресурсы, инсеты
- **Evidence:** `Common.kt:67-94`, `BlogScreens.kt:146-169`,
  `SysScreens.kt:76-86`, `SettingsScreen.kt:95`, `NotificationsScreen.kt:123`;
  `strings.xml` = 1 строка, 0 `stringResource`; вложенные `Scaffold` в 5 экранах.
- **Варианты:** `ArtelTopBar`/`ScreenScaffold`; поэкранный вынос строк;
  `contentWindowInsets = WindowInsets(0,0,0,0)`.

### B34. Android: TG-экраны показывают API-жаргон
- **Evidence:** `TgScreens.kt:158-186,278-305,419-429`.
- **Варианты:** человеческие подписи + выбор чата/топика из алиасов.

### B35. Android: блог ограничен 20 постами без «ещё»
- **Evidence:** `BlogScreens.kt:113,532-559`.
- **Варианты:** пагинация/поиск/фильтр.

### B36. Android: холодный старт и Compose-перф
- **Evidence:** `themes.xml:2-3` (белый `windowBackground`);
  `Common.kt:190-235` (4 `rememberInfiniteTransition`);
  `ChatScreen.kt:202-206` (автоскролл на токен);
  `DashboardScreen.kt:286-295` (чтение анимации в композиции);
  `CalendarScreen.kt:300,342-343` (форматтер в item).
- **Варианты:** фон по теме + splashscreen + baseline profile; одна shimmer-
  transition; `scrollToItem` во время стрима; top-level форматтеры.

### B37. Android: один `OkHttpClient` на стримы
- **Evidence:** `ArtelRepository.kt:424-428,490-494`.
- **Варианты:** общий клиент + `newBuilder().readTimeout(0)`.

### B38. Скрипт доставки APK: память, caption, идемпотентность
- **Evidence:** `scripts/send-apk-telegram.mts:99-101,192-244`.
- **Почему:** APK дважды в памяти; caption берёт версию из debug-metadata даже
  при `--apk`; повтор после таймаута может дать дубль.
- **Варианты:** stream-загрузка; metadata рядом с APK/дата mtime; claim не
  освобождать при неизвестном исходе.

### B39. Android: мёртвый код и зависимости
- **Evidence:** `data/api/TgSseParser.kt:61-73`, `core/UiState.kt:10-14`,
  `ApiError.kt:17-19`, `okhttp-logging` без интерсептора,
  `CredentialsStore.clearToken` не вызывается.
- **Варианты:** удалить или использовать (логирование только в debug).

### B40. Web: мёртвые экспорты и дублирование SQLite-слоёв
- **Evidence:** `web/lib/server/web-session-store.ts:450-457`,
  `web/lib/server/challenge.ts:239`, `outbox.ts`, `web-session-store.ts`.
- **Варианты:** удалить/пометить; свести соединения в `db.ts`.

---

## Как завести issues повторно

Скрипт идемпотентен по заголовку (существующие issues пропускаются). После
`gh auth login` (или `export GH_TOKEN=...` с правом `issues:write`):

```bash
cd /root/alex-glad-challenge
gh label create P2 --color FBCA04 --force
gh label create P3 --color 0E8A16 --force
gh label create loop-run --color 1D76DB --force
gh milestone create run-2026-12-06 --title "run-2026-12-06" || true
gh issue create --title "B2 web: не держать withDb на время LLM" --label P2 --label loop-run --milestone run-2026-12-06 --body-file docs/product-audit-2026-12-06-backlog.md
```

Для точного разбиения — по одной issue на пункт `B*`, в теле — блок этого
файла; связанные пункты ссылаются друг на друга (`Refs #N`).
