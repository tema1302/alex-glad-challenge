// /notifications — центр уведомлений: href ведёт к цели, поштучный read,
// явное состояние ошибки с повтором (сбой не выглядит как «пусто»).
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { SectionHead } from '../components/ui/SectionHead';
import { EmptyState } from '../components/ui/EmptyState';
import { safeNotificationHref } from '../../lib/shared/notification-href';

interface Notification {
  id: number;
  type: string;
  title: string;
  body: string;
  href: string | null;
  read: boolean;
  createdAt: string;
}

export default function NotificationsPage() {
  const [items, setItems] = useState<Notification[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await fetch('/api/notifications');
      if (!r.ok) {
        setError(`Не удалось загрузить уведомления (HTTP ${r.status})`);
        setItems([]);
        return;
      }
      const data = (await r.json()) as { unread: number; notifications: Notification[] };
      setItems(data.notifications);
      setUnread(data.unread);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить уведомления');
      setItems([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const markAll = async () => {
    const r = await fetch('/api/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'markAllRead' }),
    });
    if (!r.ok) {
      setError(`Не удалось отметить прочитанными (HTTP ${r.status})`);
      return;
    }
    void load();
  };

  const markRead = async (id: number) => {
    const r = await fetch('/api/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'markRead', id }),
    });
    if (!r.ok) {
      setError(`Не удалось отметить уведомление (HTTP ${r.status})`);
      return;
    }
    setItems((prev) => prev?.map((n) => (n.id === id ? { ...n, read: true } : n)) ?? prev);
    setUnread((prev) => Math.max(0, prev - 1));
  };

  return (
    <div className="space-y-6">
      <SectionHead
        code="product · alerts"
        title="Уведомления"
        description="События автоматизации, публикаций и задач."
        actions={unread > 0 ? <Button variant="primary" onClick={markAll}>Прочитать все</Button> : undefined}
      />
      {error ? (
        <Card tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-warn">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => void load()}>
              Повторить
            </Button>
          </div>
        </Card>
      ) : null}
      {items == null ? (
        <p className="text-sm text-dim">Загрузка…</p>
      ) : items.length === 0 ? (
        <EmptyState title="Уведомлений нет" hint="Здесь появятся события публикаций, автоматизации и дедлайнов." />
      ) : (
        <Card>
          <ul className="space-y-2">
            {items.map((n) => {
              const href = safeNotificationHref(n.href);
              const className = `block w-full rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-accent-dim ${
                n.read ? 'opacity-60' : ''
              }`;
              const body = (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium text-ink">{n.title}</p>
                    <span className="shrink-0 text-xs text-dim">
                      {n.createdAt.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-dim">{n.body}</p>
                </>
              );
              return (
                <li key={n.id}>
                  {href == null ? (
                    <button type="button" onClick={() => void markRead(n.id)} className={className}>
                      {body}
                    </button>
                  ) : href.startsWith('/') ? (
                    <Link href={href} onClick={() => void markRead(n.id)} className={className}>
                      {body}
                    </Link>
                  ) : (
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => void markRead(n.id)}
                      className={className}
                    >
                      {body}
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </div>
  );
}
