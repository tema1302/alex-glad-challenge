// Тесты церковного календаря: guarded production-контракт (pending placeholder
// ИЛИ approved full coverage), синтетическая approved-ветка, fixture-контракт,
// placeholder fail-closed, строгая валидация формы, coverage/weekday/missing-day,
// clean() строк. Битый JSON/невалидные файлы — через явный путь (temp), без сети.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ChurchCalendarError,
  createChurchCalendarLookup,
  formatChurchDayBlock,
  loadChurchCalendar,
  weekdayForDate,
  type ChurchCalendar,
  type ChurchRank,
} from './churchCalendar.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, '..', 'data', 'churchCalendar', 'fixture-2026.json');

/** Форма JSON-файла для тестовых мутаций (rank — string, чтобы писать невалидные). */
interface TestCalendarFile {
  meta: { source: string; generatedAt: string; reviewedBy: string; coverage: string[] };
  days: Record<
    string,
    {
      date: string;
      weekday: string;
      feast: string;
      rank: string;
      afterfeastOf: string | null;
      fasting: string | null;
      saints: string[];
      readings: string[];
    }
  >;
}

function safeRm(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw e;
  }
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'church-cal-'));
  try {
    fn(dir);
  } finally {
    safeRm(dir);
  }
}

function writeCalendar(dir: string, value: TestCalendarFile): string {
  const file = path.join(dir, 'calendar.json');
  writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

/** Минимальный валидный файл (утверждённый) для тестов формы. */
function approvedFile(date = '2026-12-12'): TestCalendarFile {
  return {
    meta: {
      source: 'test',
      generatedAt: '2026-12-07',
      reviewedBy: 'test-owner',
      coverage: ['2026-12-01', '2026-12-31'],
    },
    days: {
      [date]: {
        date,
        weekday: weekdayForDate(date),
        feast: 'Тестовый праздник',
        rank: 'feast',
        afterfeastOf: null,
        fasting: null,
        saints: ['тестовый святой'],
        readings: [],
      },
    },
  };
}

const RANKS: readonly ChurchRank[] = [
  'twelfth',
  'great',
  'feast',
  'sunday',
  'memorial',
  'ordinary',
];

const PRESET_WEEKDAYS: ReadonlySet<string> = new Set(['суббота', 'воскресенье']);

/** Ключевые даты approved-контракта: наличие + тема feast, без фиксации rank. */
const APPROVED_KEY_DATES: ReadonlyArray<{
  readonly date: string;
  readonly label: string;
  readonly feastRe: RegExp;
}> = [
  { date: '2027-01-07', label: 'Рождество', feastRe: /Рождеств/i },
  { date: '2027-01-19', label: 'Крещение', feastRe: /Крещен/i },
  { date: '2027-05-02', label: 'Пасха', feastRe: /Пасх/i },
];

/** Все даты YYYY-MM-DD включительно (полдень UTC — без DST-сдвигов). */
function datesInRange(from: string, to: string): string[] {
  const [y, m, d] = from.split('-').map(Number);
  const end = Date.parse(`${to}T12:00:00Z`);
  const dates: string[] = [];
  for (let t = Date.UTC(y, m - 1, d, 12); t <= end; t += 86_400_000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  return dates;
}

/**
 * Требования к утверждённому production-календарю (#353). Пока production
 * pending, helper не вызывается на нём; approved-ветка проверяется синтетикой.
 * Конкретный rank ключевых дат не фиксируется — маппинг Пасхи (`pascha`) открыт.
 */
function assertApprovedCalendar(cal: ChurchCalendar): void {
  const reviewed = cal.meta.reviewedBy.trim().toLowerCase();
  assert.ok(reviewed.length > 0, 'reviewedBy утверждённого календаря не заполнен');
  assert.ok(
    reviewed !== 'pending' && reviewed !== 'fixture',
    `reviewedBy «${cal.meta.reviewedBy}» не утверждён владельцем`,
  );

  const source = cal.meta.source.trim().toLowerCase();
  assert.ok(source.length > 0, 'source утверждённого календаря пуст');
  assert.ok(source !== 'pending owner approval', 'source всё ещё placeholder «pending owner approval»');

  const [from, to] = cal.meta.coverage;
  assert.ok(from <= '2026-12-01', `coverage начинается позже 2026-12-01: ${from}`);
  assert.ok(to >= '2027-12-31', `coverage заканчивается раньше 2027-12-31: ${to}`);

  const keys = Object.keys(cal.days);
  assert.ok(keys.length > 0, 'days утверждённого календаря пуст');

  for (const key of keys) {
    assert.ok(key >= from && key <= to, `день ${key} вне coverage [${from}, ${to}]`);
    const day = cal.days[key];
    assert.equal(day.date, key, `days[${key}].date не совпадает с ключом`);
    assert.equal(day.weekday, weekdayForDate(day.date), `weekday для ${key} не совпадает с вычисленным`);
    assert.ok(RANKS.includes(day.rank), `rank «${day.rank}» для ${key} вне enum`);
    assert.ok(
      day.afterfeastOf === null || typeof day.afterfeastOf === 'string',
      `afterfeastOf для ${key} должен быть строкой или null`,
    );
    assert.ok(
      day.fasting === null || typeof day.fasting === 'string',
      `fasting для ${key} должен быть строкой или null`,
    );
    assert.ok(Array.isArray(day.saints), `saints для ${key} должен быть массивом`);
    assert.ok(Array.isArray(day.readings), `readings для ${key} должен быть массивом`);
  }

  // Пресетные дни (Сб/Вс) обязаны присутствовать на всём coverage: иначе
  // утверждённый календарь даст missing-day на штатном храмовом слоте.
  for (const date of datesInRange(from, to)) {
    if (!PRESET_WEEKDAYS.has(weekdayForDate(date))) continue;
    assert.ok(cal.days[date], `нет пресетного дня ${date} (${weekdayForDate(date)})`);
  }

  for (const { date, label, feastRe } of APPROVED_KEY_DATES) {
    const day = cal.days[date];
    assert.ok(day, `нет ключевой даты ${date} (${label})`);
    assert.ok(day.feast.trim().length > 0, `пустой feast для ${date} (${label})`);
    assert.match(day.feast, feastRe, `feast ${date} не упоминает ${label}: «${day.feast}»`);
  }
}

/**
 * Синтетический approved-календарь: только для проверки guard, НЕ production
 * данные и не богослужебный источник. Все дни 2026-12-01…2027-12-31, чтобы
 * прошли проверки плотности; праздники — заглушки, кроме ключевых дат.
 */
function syntheticApprovedFile(): TestCalendarFile {
  const keyFeasts: Readonly<Record<string, string>> = {
    '2027-01-07': 'Рождество Христово (синтетика)',
    '2027-01-19': 'Крещение Господне (синтетика)',
    '2027-05-02': 'Пасха (синтетика)',
  };
  const days: TestCalendarFile['days'] = {};
  for (const date of datesInRange('2026-12-01', '2027-12-31')) {
    days[date] = {
      date,
      weekday: weekdayForDate(date),
      feast: keyFeasts[date] ?? 'Тестовый праздник (синтетика)',
      rank: 'ordinary',
      afterfeastOf: null,
      fasting: null,
      saints: [],
      readings: [],
    };
  }
  return {
    meta: {
      source: 'СИНТЕТИЧЕСКИЙ тестовый календарь — НЕ production данные',
      generatedAt: '2026-12-07',
      reviewedBy: 'synthetic-test-owner',
      coverage: ['2026-12-01', '2027-12-31'],
    },
    days,
  };
}

test('churchCalendar: production-файл — pending placeholder ИЛИ approved full coverage', () => {
  const cal = loadChurchCalendar();
  const reviewed = cal.meta.reviewedBy.trim().toLowerCase();

  if (!reviewed || reviewed === 'pending' || reviewed === 'fixture') {
    // Текущее ожидаемое состояние. reviewedBy='fixture' в production-файле —
    // тоже дефект: утверждение владельцем не выполнено.
    assert.equal(reviewed, 'pending', 'production-файл должен быть pending или утверждён');
    assert.equal(cal.meta.source, 'pending owner approval');
    assert.deepEqual(cal.meta.coverage, ['2026-12-01', '2027-12-31']);
    assert.deepEqual(cal.days, {});

    // Обязательный lookup: валидная по форме заглушка не должна отдавать данные.
    const lookup = createChurchCalendarLookup(cal);
    assert.throws(
      () => lookup.lookup('2026-12-12'),
      (e: unknown) => {
        assert.ok(e instanceof ChurchCalendarError);
        assert.equal(e.reason, 'pending');
        return true;
      },
    );
    return;
  }

  // Смена одного reviewedBy без полного покрытия/ключевых дат валит тест.
  assertApprovedCalendar(cal);
});

test('churchCalendar: approved-ветка guard проходит на синтетическом календаре', () => {
  withTempDir((dir) => {
    const cal = loadChurchCalendar(writeCalendar(dir, syntheticApprovedFile()));
    assertApprovedCalendar(cal); // положительный прогон: approved-ветка не мёртвая

    // Мутация 1: пропала пресетная суббота → guard обязан упасть.
    const missingWeekend = syntheticApprovedFile();
    delete missingWeekend.days['2026-12-05'];
    assert.throws(
      () => assertApprovedCalendar(loadChurchCalendar(writeCalendar(dir, missingWeekend))),
      /пресетного дня 2026-12-05/,
    );

    // Мутация 2: пропала ключевая дата (Рождество) → guard обязан упасть.
    const missingFeast = syntheticApprovedFile();
    delete missingFeast.days['2027-01-07'];
    assert.throws(
      () => assertApprovedCalendar(loadChurchCalendar(writeCalendar(dir, missingFeast))),
      /ключевой даты 2027-01-07/,
    );

    // Мутация 3: сломан weekday → падает уже загрузчик (reason=weekday).
    const badWeekday = syntheticApprovedFile();
    badWeekday.days['2026-12-13'].weekday = 'понедельник';
    assert.throws(
      () => loadChurchCalendar(writeCalendar(dir, badWeekday)),
      (e: unknown) => {
        assert.ok(e instanceof ChurchCalendarError);
        assert.equal(e.reason, 'weekday');
        return true;
      },
    );

    // Мутация 4: helper сам сверяет weekday, даже если объект собран в обход loader.
    const tampered: ChurchCalendar = {
      meta: cal.meta,
      days: {
        ...cal.days,
        '2026-12-13': { ...cal.days['2026-12-13'], weekday: 'понедельник' },
      },
    };
    assert.throws(() => assertApprovedCalendar(tampered), /weekday для 2026-12-13/);
  });
});

test('churchCalendar: fixture-файл помечен fixture и не отдаёт данные (production-guard)', () => {
  const cal = loadChurchCalendar(FIXTURE_PATH);
  assert.equal(cal.meta.reviewedBy, 'fixture');
  assert.match(cal.meta.source, /ВЫДУМАННЫЕ/);
  assert.ok(Object.keys(cal.days).length >= 3, 'несколько дат');
  const lookup = createChurchCalendarLookup(cal);
  assert.throws(() => lookup.lookup('2026-12-06'), ChurchCalendarError);
});

test('churchCalendar: fixture-контракт — дни внутри coverage, date===key, weekday, rank, массивы', () => {
  const cal = loadChurchCalendar(FIXTURE_PATH);
  const [from, to] = cal.meta.coverage;
  const keys = Object.keys(cal.days);
  assert.ok(keys.length >= 3, 'фикстура содержит несколько дат');
  for (const key of keys) {
    assert.ok(key >= from && key <= to, `fixture-день ${key} вне coverage [${from}, ${to}]`);
    const day = cal.days[key];
    assert.equal(day.date, key, `fixture days[${key}].date не совпадает с ключом`);
    assert.equal(day.weekday, weekdayForDate(day.date), `fixture weekday для ${key} не совпадает`);
    assert.ok(RANKS.includes(day.rank), `fixture rank «${day.rank}» для ${key} вне enum`);
    assert.ok(day.afterfeastOf === null || typeof day.afterfeastOf === 'string');
    assert.ok(day.fasting === null || typeof day.fasting === 'string');
    assert.ok(Array.isArray(day.saints), `fixture saints для ${key} должен быть массивом`);
    assert.ok(Array.isArray(day.readings), `fixture readings для ${key} должен быть массивом`);
  }
});

test('churchCalendar: утверждённый календарь из fixture-данных (DI) — lookup и попразднство', () => {
  const fixture = loadChurchCalendar(FIXTURE_PATH);
  // Тестовый DI: данные фикстуры с явной маркировкой утверждения владельцем теста.
  const approved: ChurchCalendar = {
    meta: { ...fixture.meta, reviewedBy: 'test-owner' },
    days: fixture.days,
  };
  const lookup = createChurchCalendarLookup(approved);
  const afterfeast = lookup.lookup('2026-12-06');
  assert.equal(afterfeast.rank, 'sunday');
  assert.match(afterfeast.afterfeastOf ?? '', /Введение во храм/);
  const block = formatChurchDayBlock(afterfeast);
  assert.match(block, /^=== ЦЕРКОВНЫЙ КАЛЕНДАРЬ НА 2026-12-06 \(воскресенье\) ===/);
  assert.match(block, /Праздник\/память: /);
  assert.match(block, /Ранг: sunday/);
  assert.match(block, /Попразднство: .*Введение во храм/);
  assert.match(block, /Пост: /);
  assert.match(block, /Святые: /);

  const ordinary = lookup.lookup('2026-12-13');
  assert.equal(ordinary.afterfeastOf, null);
  assert.match(formatChurchDayBlock(ordinary), /Попразднство: попразднства нет/);
  const noFast = lookup.lookup('2026-12-19');
  assert.equal(noFast.fasting, null);
  assert.match(formatChurchDayBlock(noFast), /Пост: поста нет/);
});

test('churchCalendar: пропуск даты внутри coverage → missing-day; вне coverage → coverage', () => {
  const fixture = loadChurchCalendar(FIXTURE_PATH);
  const lookup = createChurchCalendarLookup({
    meta: { ...fixture.meta, reviewedBy: 'test-owner' },
    days: fixture.days,
  });
  // 2026-12-20 внутри coverage, но записи нет (пропуск в фикстуре).
  try {
    lookup.lookup('2026-12-20');
    assert.fail('ожидался ChurchCalendarError');
  } catch (e) {
    assert.ok(e instanceof ChurchCalendarError);
    assert.equal(e.reason, 'missing-day');
  }
  try {
    lookup.lookup('2027-06-01');
    assert.fail('ожидался ChurchCalendarError');
  } catch (e) {
    assert.ok(e instanceof ChurchCalendarError);
    assert.equal(e.reason, 'coverage');
  }
  assert.throws(() => lookup.lookup('не дата'), ChurchCalendarError);
});

test('churchCalendar: битый JSON / отсутствующий файл → ChurchCalendarError', () => {
  withTempDir((dir) => {
    const broken = path.join(dir, 'broken.json');
    writeFileSync(broken, '{ "meta": ', 'utf8');
    assert.throws(() => loadChurchCalendar(broken), ChurchCalendarError);
    assert.throws(() => loadChurchCalendar(path.join(dir, 'missing.json')), (e: unknown) => {
      assert.ok(e instanceof ChurchCalendarError);
      assert.equal(e.reason, 'unavailable');
      return true;
    });
  });
});

test('churchCalendar: weekday-mismatch / невалидный rank / date≠key / coverage from>to → ошибка формы', () => {
  withTempDir((dir) => {
    const badWeekday = approvedFile();
    badWeekday.days['2026-12-12'].weekday = 'понедельник';
    assert.throws(() => loadChurchCalendar(writeCalendar(dir, badWeekday)), (e: unknown) => {
      assert.ok(e instanceof ChurchCalendarError);
      assert.equal(e.reason, 'weekday');
      return true;
    });

    const badRank = approvedFile();
    badRank.days['2026-12-12'].rank = 'mega';
    assert.throws(() => loadChurchCalendar(writeCalendar(dir, badRank)), ChurchCalendarError);

    const badKey = approvedFile();
    badKey.days['2026-12-13'] = badKey.days['2026-12-12'];
    delete badKey.days['2026-12-12'];
    assert.throws(() => loadChurchCalendar(writeCalendar(dir, badKey)), ChurchCalendarError);

    const badCoverage = approvedFile();
    badCoverage.meta.coverage = ['2026-12-31', '2026-12-01'];
    assert.throws(() => loadChurchCalendar(writeCalendar(dir, badCoverage)), ChurchCalendarError);
  });
});

test('churchCalendar: clean() строк при загрузке (control chars вырезаются, переносы сохранены)', () => {
  withTempDir((dir) => {
    const file = approvedFile();
    file.days['2026-12-12'].feast = 'Праздник\u0000\u0007 с\tтабом';
    const cal = loadChurchCalendar(writeCalendar(dir, file));
    const day = cal.days['2026-12-12'];
    assert.ok(day);
    assert.equal(day.feast, 'Праздник с\tтабом');
    assert.match(formatChurchDayBlock(day), /Праздник\/память: Праздник с\tтабом/);
  });
});

test('churchCalendar: weekdayForDate сверяется с реальными датами', () => {
  assert.equal(weekdayForDate('2026-12-07'), 'понедельник');
  assert.equal(weekdayForDate('2026-12-12'), 'суббота');
  assert.equal(weekdayForDate('2026-12-13'), 'воскресенье');
});
