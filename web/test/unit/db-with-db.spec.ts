// Unit: withDb — serial-очередь + реентрантность (B2).
import { describe, expect, it } from 'vitest';

import { withDb } from '../../lib/server/db';

describe('withDb', () => {
  it('вложенный withDb не виснет (дедлок)', async () => {
    const result = await withDb(() => withDb(() => 42));
    expect(result).toBe(42);
  });

  it('сериализует параллельные вызовы', async () => {
    const order: string[] = [];
    await Promise.all([
      withDb(async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('a-end');
      }),
      withDb(() => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('ошибка одного вызова не рвёт очередь', async () => {
    await expect(
      withDb(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(withDb(() => 'ok')).resolves.toBe('ok');
  });
});
