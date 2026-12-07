# Церковный календарь: данные, процесс, fail-closed

Локальный JSON-календарь для храмовых preset-задач расписания
(`temple-saturday` / `temple-sunday`). Рантайм читает **только локальный файл**:
никаких fetch/scrape/API-ключей; данные не выдумываются. Источник и покрытие
утверждает владелец (issue #353); до утверждения действует fail-closed — прогон
храмовой задачи падает в error без поста и публикации (ожидаемое поведение).

- Загрузчик: `challenge/src/core/churchCalendar.ts` (`loadChurchCalendar`,
  `createChurchCalendarLookup`, `formatChurchDayBlock`, `ChurchCalendarError`).
- Production-файл: `challenge/src/data/churchCalendar/2026-2027.json`.
- Фикстура: `challenge/src/data/churchCalendar/fixture-2026.json` — только для
  тестов.
- Путь резолвится **от модуля** (`fileURLToPath(import.meta.url)`), не через
  `dataPath()`: это статические данные репозитория, а не runtime `.data`.

## Формат JSON

Шаблон формата (значения в угловых скобках — placeholder, не данные календаря):

```json
{
  "meta": {
    "source": "<human-readable source>",
    "generatedAt": "2026-12-01",
    "reviewedBy": "<owner>",
    "coverage": ["2026-12-01", "2027-12-31"]
  },
  "days": {
    "2026-12-13": {
      "date": "2026-12-13",
      "weekday": "воскресенье",
      "feast": "<праздник или Неделя>",
      "rank": "sunday",
      "afterfeastOf": null,
      "fasting": "<пост или null>",
      "saints": ["<память>"],
      "readings": ["<чтения>"],
      "source": "<ссылка/издание>"
    }
  }
}
```

### Поля `meta`

| Поле | Тип | Правила |
|---|---|---|
| `source` | string | источник данных (human-readable); обязателен |
| `generatedAt` | string `YYYY-MM-DD` | дата генерации |
| `reviewedBy` | string | кто проверил; пустой / `pending` / `fixture` → lookup fail-closed |
| `coverage` | `[from, to]` | пара дат `YYYY-MM-DD`, `from ≤ to`; дата вне покрытия → fail-closed |

### Поля дня (`days[date]`)

| Поле | Тип | Правила |
|---|---|---|
| ключ / `date` | string `YYYY-MM-DD` | ключ должен совпадать с `date`; реальная дата |
| `weekday` | string | русское название; сверяется с вычисленным по дате (полдень UTC, без DST-сдвигов) |
| `feast` | string | праздник / память / Неделя |
| `rank` | enum | `twelfth`, `great`, `feast`, `sunday`, `memorial`, `ordinary` |
| `afterfeastOf` | string \| null | попразднство какого праздника; `null` → «попразднства нет» |
| `fasting` | string \| null | пост; `null` → «поста нет» |
| `saints` | string[] | памяти святых |
| `readings` | string[] | чтения (в промпт-блок не входят) |
| `source` | string (опц.) | только для аудита |

`rank` и `afterfeastOf` обязательны (`afterfeastOf` может быть `null`), чтобы
промпт мог явно сказать «идёт попразднство» или «попразднства нет».

## Процесс: генерация → проверка → утверждение

1. **Офлайн-генерация вне рантайма** — скрипт или ручная сверка по
   авторитетному источнику; никакого скрейпинга в рантайме.
2. **Ручная проверка владельцем/священником** — праздники, ранги, попразднства,
   посты, дни недели.
3. **`reviewedBy` заполняется** именем проверившего; `source` — human-readable
   источник; `generatedAt` — дата генерации.
4. **Покрытие ≥ 12 месяцев** (минимум 2026-12-01 … 2027-12-31); дата вне
   покрытия → fail-closed.
5. **Ежегодное обновление — отдельной задачей**: продлить покрытие, повторно
   проверить данные, обновить `generatedAt`/`reviewedBy`. Обновление календаря
   не трогает задачи и не сбрасывает `temple_presets_version`.

## Placeholder и fixture-маркировка

- **Placeholder (текущее состояние production-файла):** `reviewedBy="pending"`,
  `source="pending owner approval"`, `days={}` → любой lookup fail-closed
  (reason `pending`). До закрытия #353 и утверждения данных владельцем прогоны
  храмовых задач видимо падают в error — это ожидаемое поведение, не дефект.
- **Fixture:** `reviewedBy="fixture"` — только для тестов; выдуманные данные
  явно помечены (`fixture`, «ВЫДУМАННЫЕ тестовые данные»). Production-guard
  отвергает `fixture` так же, как `pending`. Тесты используют явный путь/DI,
  не production-файл.

## Правила fail-closed

Любое нарушение → `ChurchCalendarError` → раннер изолирует ошибку: run=`error`,
`post_id=null`, публикации нет. Ошибки ретраятся до `MAX_ATTEMPTS=3` на
`slot_key`, затем слот останавливается; новый недельный ключ — новая серия.
Lookup идёт по `slot.localDate` (вчерашний сдвиг окна 180 минут), не по
«сегодня сервера».

| Причина | `reason` | Когда |
|---|---|---|
| Файл недоступен | `unavailable` | отсутствует / не читается |
| Битый JSON / невалидная форма | `invalid` | `JSON.parse`, форма `meta`/`days`, неизвестный `rank`, невалидные даты, `coverage from > to` |
| Не утверждён | `pending` | `reviewedBy` пустой / `pending` / `fixture` |
| Вне покрытия | `coverage` | `date < from` или `date > to` |
| Нет записи | `missing-day` | `days[date]` отсутствует |
| Weekday не совпал | `weekday` | `weekday` записи ≠ вычисленному по дате |

`schedule_preview` не падает: показывает статус календаря
(`ok` / `missing` / `pending` / `not-required`) и собирает остальной промпт.
В режиме run отсутствие календаря — throw до генерации.

## Промпт-блок и sanitization

Каждая строка календаря проходит `clean()` при загрузке (внешний контент —
tainted); `clean()` сохраняет `\n`/`\t`, структура не теряется. Блок промпта
(`formatChurchDayBlock`):

```text
=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА <date> (<weekday>) ===
Праздник/память: ...
Ранг: ...
Попразднство: ... (или «попразднства нет»)
Пост: ... (или «поста нет»)
Святые: ... (или «нет»)
```

`readings` и `source` в промпт-блок не входят (`source` — только для аудита).

## Включение контента (чек-лист)

1. Закрыть #353: владелец утвердил источник и данные.
2. Заполнить `reviewedBy` (не `pending`/`fixture`), `source`, `generatedAt`.
3. Покрытие ≥ 12 месяцев; проверить даты, weekday, попразднства.
4. Smoke на копии `.data` (не рабочей): прогон создаёт черновик, не отправлять
   в TG.
5. `autoPublish` остаётся `0` до ручного smoke и явного решения владельца;
   warned-черновик не публикуется даже при `autoPublish=1`.
