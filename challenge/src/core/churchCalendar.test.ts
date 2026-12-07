// Тесты церковного календаря: placeholder fail-closed, fixture-маркировка,
// строгая валидация формы, coverage/weekday/missing-day, clean() строк.
// Битый JSON/невалидные файлы — через явный путь (temp), без сети.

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

test('churchCalendar: production-placeholder загружается, но любой lookup fail-closed (pending)', () => {
  const cal = loadChurchCalendar();
  assert.equal(cal.meta.reviewedBy, 'pending');
  assert.equal(cal.meta.source, 'pending owner approval');
  assert.deepEqual(cal.meta.coverage, ['2026-12-01', '2027-12-31']);
  assert.deepEqual(cal.days, {});
  const lookup = createChurchCalendarLookup(cal);
  assert.throws(() => lookup.lookup('2026-12-12'), ChurchCalendarError);
  try {
    lookup.lookup('2026-12-12');
  } catch (e) {
    assert.ok(e instanceof ChurchCalendarError);
    assert.equal(e.reason, 'pending');
  }
});

test('churchCalendar: fixture-файл помечен fixture и не отдаёт данные (production-guard)', () => {
  const cal = loadChurchCalendar(FIXTURE_PATH);
  assert.equal(cal.meta.reviewedBy, 'fixture');
  assert.match(cal.meta.source, /ВЫДУМАННЫЕ/);
  assert.ok(Object.keys(cal.days).length >= 3, 'несколько дат');
  const lookup = createChurchCalendarLookup(cal);
  assert.throws(() => lookup.lookup('2026-12-06'), ChurchCalendarError);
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
