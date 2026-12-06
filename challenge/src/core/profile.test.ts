// B3: имя профиля — имя файла; path traversal должен падать и в core.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ProfileManager, isValidProfileName } from './profile.js';

test('isValidProfileName: разрешает буквы/цифры/_/- и кириллицу', () => {
  assert.equal(isValidProfileName('default'), true);
  assert.equal(isValidProfileName('профиль-1'), true);
  assert.equal(isValidProfileName('a_b-c9'), true);
  assert.equal(isValidProfileName('../../x'), false);
  assert.equal(isValidProfileName('a/b'), false);
  assert.equal(isValidProfileName('a\\b'), false);
  assert.equal(isValidProfileName('a'.repeat(65)), false);
  assert.equal(isValidProfileName(''), false);
});

test('ProfileManager: load/save/delete не выходят из каталога профилей', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profiles-'));
  try {
    const outside = path.join(dir, '..', 'escape.json');
    writeFileSync(outside, '{}', 'utf-8');
    const pm = new ProfileManager(path.join(dir, 'profiles'));

    assert.throws(() => pm.create('../escape'), /Недопустимое имя профиля/);
    assert.throws(() => pm.load('../escape'), /Недопустимое имя профиля/);
    assert.throws(() => pm.delete('../escape'), /Недопустимое имя профиля/);

    // Валидный профиль работает как раньше.
    pm.create('default');
    pm.set('стиль', 'сухой');
    pm.save();

    const reloaded = new ProfileManager(path.join(dir, 'profiles'));
    assert.equal(reloaded.load('default'), true);
    assert.equal(reloaded.get('стиль'), 'сухой');

    assert.equal(reloaded.delete('default'), false); // активный не удаляется
    assert.equal(reloaded.delete('other'), false);
    assert.equal(existsSync(outside), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
