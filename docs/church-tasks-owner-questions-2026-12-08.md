# Church tasks v2 — вопросы владельцу и очередь следующим агентам (2026-12-08)

Состояние: `main` обновляется коммитами этой сессии (4 кодовых коммита:
#356/#357, Android A+, guarded-календарь, docs) плюс этот документ.
Профиль — `business-feature`; работа велась в `feat/church-tasks-wp`,
запускается в `main` по команде владельца.
Production-календарь остаётся `pending`/`days={}` и fail-closed: данные не
генерировались и не выдумывались.

Документ — рабочий: сначала вопросы владельцу с вариантами и рекомендацией,
затем backlog для следующих агентов, готовые промпты и шаблон ответа.

---

## 1. Вопросы владельцу

Ответить можно коротко: `Q1=A, Q2=A, …` (см. шаблон в §4). Если принимаете все
рекомендации — напишите `все A`, кроме тех, где хотите иначе.

### Q1. Источник церковного календаря 2027 (блокер #353)

| Вариант | Что это | Плюсы | Минусы |
|---|---|---|---|
| **A (рекомендую)** | Официальное издание Московской Патриархии «Православный церковный календарь 2027» + Богослужебные указания 2027 (бумага/PDF) | Канон, максимальная точность, простая лицензия на ручную таблицу | Нужен доступ к изданию; ручная сверка 3–6 ч |
| B | `azbyka.ru` как цифровой черновик + ручная сверка с изданием | Быстрее набирать | API — по заявке/одобрению, публичный ICS — скользящее окно 39 дней, не год; нужно разрешение |
| C | Другой источник (указать издание/сайт и кто имеет доступ) | — | Оценим отдельно |

**Нужно от вас:** точное название/год издания и у кого оно есть. Рекомендация:
A как канон, B — только как вспомогательная сверка.

### Q2. Кто проверяет и что писать в `reviewedBy`

| Вариант | Формат | Комментарий |
|---|---|---|
| **A (рекомендую)** | `настоятель <имя>, <дата>` (владелец фиксирует) | Проверяет священник, ответственность за строку — на владельце |
| B | `владелец <имя>, <дата>` | Быстрее, но нет независимой проверки |
| C | Внешний рецензент | Нужны контакты/доступ |

### Q3. `rank` для Пасхи

| Вариант | Что меняется | Комментарий |
|---|---|---|
| **A (рекомендую)** | Пасха = `great` | Без изменения core-контракта, MVP |
| B | Добавить `pascha` в `ChurchRank` | Core + web + Android + тесты; точнее семантически |
| C | Пасха = `twelfth` | Не рекомендую: Пасха не двунадесятый праздник |

### Q4. Политика `fasting`

| Вариант | Что писать в поле | Комментарий |
|---|---|---|
| **A (рекомендую)** | Только многодневные посты, сочельники и сплошные седмицы (`null` = поста нет) | Промпт получает короткий однозначный сигнал |
| B | Все постные дни, включая среду/пятницу, с уточнением «рыба/масло» | Точнее, но больше ручной работы и риск расхождений |
| C | Свободный текст как в источнике | Гибко, но промпт может понять неоднозначно |

### Q5. Плотность календаря

| Вариант | Покрытие | Комментарий |
|---|---|---|
| **A (рекомендую)** | Все 396 дней `2026-12-01…2027-12-31` | Будние custom-задачи не падают в missing-day |
| B | Только Сб/Вс (пресетные дни) | Меньше ручной сверки; будние задачи — fail-closed |
| C | Сб/Вс сейчас, будни — отдельной задачей | Компромисс, но нужен второй проход |

### Q6. `saints` и `readings`

| Вариант | `saints` | `readings` | Комментарий |
|---|---|---|---|
| **A (рекомендую)** | Полный список | `[]` | `readings` в промпт не входят; меньше объёма |
| B | Полный | Полный | Максимум данных, больше сверки |
| C | Только главные памяти | `[]` | Быстрее, но беднее контент |

### Q7. Разрешение на цифровой снимок

| Вариант | Что делаем | Комментарий |
|---|---|---|
| **A (рекомендую, если нет письменного разрешения)** | Ручная таблица по купленному изданию, снимок не коммитим | Без лицензионных рисков |
| B | AZBYKA API/ICS с письменным разрешением | Нужно подтверждение от AZBYKA |
| C | `orthocal.info` только для кросс-сверки Пасхи/постов | Не источник для РПЦ-канона |

### Q8. Отмена уже начатого авто-прогона при delete/disable

Сейчас: in-flight прогон не отменяется, при `autoPublish=1` может опубликовать
пост после удаления/выключения задачи (security F-1, pre-existing).

| Вариант | Что делаем | Комментарий |
|---|---|---|
| **A (рекомендую сейчас)** | Принять контракт, завести отдельную задачу | Не расширяем scope; manual-run всегда черновик |
| B | Перед publish перечитывать задачу: delete/disable отменяет публикацию | Безопаснее; нужен тест и решение, что делать с уже созданным черновиком |
| C | Запрещать delete/disable во время run | Хуже UX, гонки всё равно остаются |

### Q9. Следующий шаг Android

| Вариант | Что делаем | Комментарий |
|---|---|---|
| **A (рекомендую)** | B-вариант: POST/DELETE/run + `angle` в PATCH | Полный паритет с web; нужен серверный PATCH `angle` |
| B | Только полировка A+ (ошибки/UX) | Меньше риска, но создание/удаление остаются legacy PUT |
| C | Ждать `BLOG_TASKS_V2=1` по умолчанию | Не развиваем, пока флаг 0 |

### Q10. Приоритет WP-4 (optional hardening)

| Вариант | Порядок | Комментарий |
|---|---|---|
| **A (рекомендую)** | Bearer-scope для destructive → rate-limit `run_now` → args_hash re-check → семантические повторы притч | Закрывает самые практичные риски |
| B | Сначала args_hash re-check | Узкое crash-окно, меньше пользы |
| C | Сначала семантические повторы | Продуктово, но дороже |

### Q11. Включение флагов

| Вариант | Что включаем | Комментарий |
|---|---|---|
| **A (рекомендую)** | На локальном стенде после smoke: `BLOG_TASKS_V2=1`, `OPERATOR_ENABLED=1`, `AUTOMATION_ENABLED=1` | Видим v2/оператора в реальном UI |
| B | Оставить 0 до закрытия #353 | Консервативно; календарь всё равно fail-closed |
| C | Включить только оператора | Управление без новых карточек |

### Q12. Закрытие issues

| Вариант | Что делаем | Комментарий |
|---|---|---|
| **A (рекомендую)** | Закрыть #356/#357 после мержа; #353 оставить `blocked` до данных | Честный статус |
| B | Держать все open до ручного smoke | Дольше, но строже |
| C | Иначе (указать) | — |

---

## 2. Что осталось сделать другим агентам

Приоритеты: P0 — блокер контента; P1 — следующий шаг продукта; P2 — hardening;
P3 — долг/полировка. Никто не коммитит в `main` без явной команды владельца;
пуш в `main` = APK по §14.

### A1. P0 — данные календаря и закрытие #353 (после ответов Q1–Q7)

Вход: ответы владельца, `docs/church-calendar.md`,
`swarm-report/church-tasks-wp-research-calendar-01.md`,
`challenge/src/core/churchCalendar.ts`, `2026-2027.json`.

Шаги:
1. Зафиксировать источник/издание, разрешение, `reviewedBy`, плотность,
   `rank` Пасхи, политику `fasting`, `saints`/`readings`.
2. Сделать офлайн-снимок источника (файл/PDF/таблица) вне рантайма; не коммитить
   bulk-контент без разрешения.
3. Написать офлайн-скрипт `scripts/church-calendar/` (без `fetch`, без секретов):
   вход — нормализованная таблица, выход — §6.5 JSON; строки через `clean()`;
   отказ при `reviewedBy` pending/fixture; валидация через `loadChurchCalendar`
   до записи.
4. Заполнить `challenge/src/data/churchCalendar/2026-2027.json`:
   `meta.source/generatedAt/reviewedBy/coverage`, `days`; все Сб/Вс (и будни,
   если Q5=A).
5. Прогнать guard-тест: он сам переключится в approved-режим и проверит
   coverage/Сб/Вс/weekday/ключевые даты. Точечно сверить двунадесятые, посты,
   попразднства/отдания.
6. Smoke на копии `.data` (`CHALLENGE_DATA_DIR`): `schedule_preview` →
   `calendarStatus=ok`; `run_now` → черновик с корректным праздником, без
   публикации; `autoPublish` остаётся `0`.
7. `docs/church-calendar.md` + `CHANGELOG.md` + комментарий в #353; решение о
   `autoPublish=1` — отдельно и только после ручного чтения.

Acceptance: guard-тест зелёный в approved-режиме, smoke-черновик с праздником,
публикаций нет, `reviewedBy` заполнен, issue #353 закрыт.

### A2. P1 — Android B (полный паритет)

Вход: Q9=A, `swarm-report/church-tasks-wp-research-android-01.md` §4.2,
текущий A+.

Шаги:
1. Сервер: добавить `angle` в `blogScheduleTaskPatchSchema` (tri-state) и
   протестировать; без этого B потеряет правку угла.
2. Android: `POST /schedule`, `DELETE /schedule/[id]`, `POST …/run` (с
   ConfirmDialog для delete/run), карточки как единственный редактор,
   legacy PUT — только fallback при `tasksV2=false`.
3. Тесты: модели/JSON, ViewModel-состояния, контракт PATCH; Compose-тестов в
   проекте нет — минимум чистая логика + compile.
4. Проверки: `cd android && JAVA_HOME=/opt/jdk21 bash gradlew :app:compileDebugKotlin --offline`; focused unit; APK — только по команде владельца.

Acceptance: создание/правка/удаление/run из Android без legacy PUT; angle
сохраняется; старый сервер (`tasksV2=false`) работает по-прежнему.

### A3. P2 — отмена in-flight авто-прогона (если Q8=B)

Файлы: `challenge/src/core/agents/blogScheduleRun.ts` (перед publish
перечитать задачу: существует, enabled, слот не удалён), тест в
`blogScheduleRun.test.ts`: delete/disable во время gated LLM →
publish не вызывается, черновик остаётся/помечается.

Проверки: challenge typecheck + focused test; docs #356 обновить.

### A4. P2 — WP-4 hardening (по Q10)

- Bearer-scope: destructive-инструменты оператора недоступны по
  `MOBILE_API_TOKEN` (только cookie-сессия).
- Rate-limit на `run_now` (сейчас только оператор 10/мин).
- args_hash re-check в confirm (узкое crash-окно).
- Семантические повторы притч (вне MVP).
Файлы: `web/lib/server/operator-*`, `web/app/api/blogs/[slug]/schedule/[id]/run/route.ts`,
тесты. Acceptance: destructive без cookie → 403; 429 с retryAfter; тесты.

### A5. P3 — низкоприоритетные findings валидации

- `parseScheduleId`: ужесточить до `/^[1-9]\d*$/` (сейчас `1e3`/`0x10`
  проходят как числа; не регрессия, но лучше явно).
- `readCappedJson` для schedule-routes (сейчас `req.json()` без 64 KiB cap;
  authenticated DoS, pre-existing).
- Прямой unit-тест `scheduleRouteError` (409/404/400/не-Error fallback).
- Android Compose/UI-тесты (сейчас только компиляция и чистая логика).
- `operator-tools.toPresetKey` — прямое покрытие (сейчас косвенное).

### A6. P3 — трекер и релиз

- После мержа: закрыть #356/#357, #353 — `blocked` до данных; milestone
  `run-2026-12-07`; labels `hotfix`/`loop-run` по факту.
- APK: debug уже доставлен после пуша в `main`; release-подпись — только по
  явной команде, versionCode high-water не трогать.
- Push/PR — только по явной команде владельца.

---

## 3. Готовые промпты следующим агентам

### A1 — календарь (после ответов владельца)

```text
Ты — implementer календаря #353 проекта /root/alex-glad-challenge. Ветка feat/<slug> от main. Не коммить до барьера. Прочитай docs/church-tasks-owner-questions-2026-12-08.md (ответы владельца), docs/church-calendar.md, swarm-report/church-tasks-wp-research-calendar-01.md, challenge/src/core/churchCalendar.ts, churchCalendar.test.ts. Сделай офлайн-снимок утверждённого источника, скрипт генерации без fetch/секретов, production JSON по §6.5 с reviewedBy/source/coverage, прогони guard-тест и smoke на копии .data (preview=ok, run_now=черновик, autoPublish=0). Верни файлы, проверки, риски.
```

### A2 — Android B

```text
Ты — implementer Android B проекта /root/alex-glad-challenge. Ветка feat/<slug> от main. Не коммить до барьера. Прочитай docs/church-tasks-owner-questions-2026-12-08.md (Q9), swarm-report/church-tasks-wp-research-android-01.md §4.2, текущий A+ (BlogScheduleV2.kt, SchedulePatchJson.kt, BlogScreens.kt, BlogViewModel.kt). Добавь POST/DELETE/run и angle в PATCH (сервер+Android), подтверждения delete/run, тесты. Проверки: cd android && JAVA_HOME=/opt/jdk21 bash gradlew :app:compileDebugKotlin --offline + focused unit. APK не собирать без команды владельца.
```

### A3 — in-flight cancel

```text
Ты — implementer отмены in-flight авто-прогона проекта /root/alex-glad-challenge. Ветка feat/<slug> от main. Не коммить до барьера. Прочитай challenge/src/core/agents/blogScheduleRun.ts, blogScheduleRun.test.ts (race #356), docs/blog-studio.md. Перед publish перечитывай задачу: delete/disable отменяет публикацию, черновик остаётся; добавь тест с gated LLM. Проверки: pnpm --filter challenge typecheck; pnpm --filter challenge exec node --import tsx --test src/core/agents/blogScheduleRun.test.ts.
```

### A4 — WP-4

```text
Ты — implementer WP-4 проекта /root/alex-glad-challenge. Ветка feat/<slug> от main. Не коммить до барьера. Прочитай docs/church-tasks-handoff-2026-12-07.md WP-4, web/lib/server/operator-service.ts, operator-tools.ts, web/app/api/blogs/[slug]/schedule/[id]/run/route.ts. Сделай Bearer-scope для destructive, rate-limit run_now, args_hash re-check в confirm; тесты. Проверки: pnpm --filter web typecheck/test. Верни файлы, риски.
```

---

## 4. Шаблон ответа владельца

```text
Q1: A / B / C (если C — источник: ...)
Q2: A / B / C (reviewedBy: ...)
Q3: A / B / C
Q4: A / B / C
Q5: A / B / C
Q6: A / B / C
Q7: A / B / C
Q8: A / B / C
Q9: A / B / C
Q10: A / B / C
Q11: A / B / C
Q12: A / B / C
Примечания: ...
```

Если ответ `все A` — агент может идти по рекомендациям без дополнительных
вопросов.

---

## 5. Definition of Done для #353

- [ ] Владелец назвал источник/издание 2027 и подтвердил право на снимок.
- [ ] `reviewedBy` заполнен (не `pending`/`fixture`), `source` не placeholder.
- [ ] Coverage не уже `2026-12-01…2027-12-31`; согласована плотность (Q5).
- [ ] Решены `rank` Пасхи (Q3), `fasting` (Q4), `saints`/`readings` (Q6).
- [ ] Guard-тест зелёный в approved-режиме; ключевые даты сверены.
- [ ] Smoke на копии `.data`: preview `ok`, run_now — черновик с праздником,
      публикаций нет, `autoPublish=0`.
- [ ] `docs/church-calendar.md` и `CHANGELOG.md` обновлены; #353 закрыт.
- [ ] Решение о `autoPublish=1` — отдельно, после ручного чтения поста.
