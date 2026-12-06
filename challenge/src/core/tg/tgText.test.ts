import test from 'node:test';
import assert from 'node:assert/strict';
import { truncateGraphemes, truncateBytes, sliceGraphemes } from './tgText.js';
import { splitText } from './botQueue.js';

const FAMILY = '👨‍👩‍👧‍👦';
const encoder = new TextEncoder();

test('truncateGraphemes: не рвёт ZWJ-эмодзи и surrogate pairs', () => {
  const out = truncateGraphemes(`${FAMILY}${FAMILY}${FAMILY}`, 2);
  assert.equal(out, `${FAMILY}${FAMILY}…`);
  assert.ok(!out.includes('\uFFFD'));
});

test('truncateBytes: подпись кнопки ≤ 60 UTF-8 байт', () => {
  const out = truncateBytes('Александр Константинопольский · 146000 · 22–26', 60);
  assert.ok(encoder.encode(out).length <= 60, `${encoder.encode(out).length} байт`);
  assert.ok(out.endsWith('…'));
});

test('sliceGraphemes: лимит в code units, эмодзи не разорван', () => {
  const out = sliceGraphemes(`${FAMILY}${FAMILY}`, 20);
  assert.equal(out, FAMILY);
});

test('splitText: куски ≤ лимита, эмодзи целы, без U+FFFD', () => {
  const chunks = splitText(`${FAMILY} `.repeat(2000), 3900);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3900, `кусок ${chunk.length}`);
    assert.ok(!chunk.includes('\uFFFD'));
  }
});
