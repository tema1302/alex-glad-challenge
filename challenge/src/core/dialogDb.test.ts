import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DialogDb } from './dialogDb.js';

// Временная БД в os.tmpdir(); teardown закрывает её и удаляет каталог.
function makeDb(): { db: DialogDb; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'dialog-db-'));
  const dbPath = path.join(dir, 'dialog.sqlite');
  const db = new DialogDb(dbPath);
  return {
    db,
    dbPath,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('stats: пустая БД даёт нули', () => {
  const { db, cleanup } = makeDb();
  try {
    assert.deepEqual(db.stats(), { chats: 0, messages: 0 });
  } finally {
    cleanup();
  }
});

test('stats: считает чаты и сообщения', () => {
  const { db, cleanup } = makeDb();
  try {
    db.createChat('chat-1', 'Первый');
    db.createChat('chat-2', 'Второй');
    db.appendMessage('chat-1', 'user', 'привет');
    db.appendMessage('chat-1', 'assistant', 'здравствуйте');
    db.appendMessage('chat-2', 'user', 'вопрос');
    assert.deepEqual(db.stats(), { chats: 2, messages: 3 });
  } finally {
    cleanup();
  }
});

test('stats: чат без сообщений учитывается в chats', () => {
  const { db, cleanup } = makeDb();
  try {
    db.createChat('chat-1', 'С сообщением');
    db.createChat('chat-2', 'Пустой');
    db.appendMessage('chat-1', 'user', 'единственное');
    assert.deepEqual(db.stats(), { chats: 2, messages: 1 });
  } finally {
    cleanup();
  }
});

test('stats: сообщение с несуществующим chat_id считается в messages, chats не меняется', () => {
  const { db, dbPath, cleanup } = makeDb();
  try {
    db.createChat('chat-1', 'Первый');
    db.appendMessage('chat-1', 'user', 'привет');

    // Прямой INSERT мимо DialogDb: сиротское сообщение без строки в chats.
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)')
        .run('ghost-chat', 'user', 'сирота');
    } finally {
      raw.close();
    }

    assert.deepEqual(db.stats(), { chats: 1, messages: 2 });
  } finally {
    cleanup();
  }
});
