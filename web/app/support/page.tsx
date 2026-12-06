// /support — FAQ-поиск + обращение в поддержку (тикет).
'use client';

import { useCallback, useEffect, useState } from 'react';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { SectionHead } from '../components/ui/SectionHead';
import { Field, INPUT_CLASS } from '../components/ui/Field';

// Форма «Обращение»: INPUT_CLASS не задаёт блочность/ширину, добавляем локально
// (глобально менять INPUT_CLASS нельзя — затронет другие страницы).
const TICKET_FIELD_CLASS = `block w-full ${INPUT_CLASS}`;

interface FaqResult {
  question: string;
  answer: string;
  score: number;
}

interface Ticket {
  id: number;
  subject: string;
  body: string;
  contact: string | null;
  status: string;
  createdAt: string;
}

const TICKET_STATUS: Record<string, string> = {
  open: 'в работе',
  closed: 'закрыто',
};

// role: alert — ошибки валидации и ошибки API; status — успех отправки.
type TicketStatus = { text: string; role: 'alert' | 'status' };

export default function SupportPage() {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<FaqResult[]>([]);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [contact, setContact] = useState('');
  const [status, setStatus] = useState<TicketStatus | null>(null);
  // In-flight guard от двойной отправки (канон — LoginForm: loading + disable).
  const [submitting, setSubmitting] = useState(false);
  const [tickets, setTickets] = useState<Ticket[] | null>(null);

  const loadTickets = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch('/api/support/tickets');
      if (!r.ok) return;
      const data = (await r.json()) as { tickets?: Ticket[] };
      setTickets(Array.isArray(data.tickets) ? data.tickets : []);
    } catch {
      setTickets([]);
    }
  }, []);

  useEffect(() => { void loadTickets(); }, [loadTickets]);

  const search = useCallback(async () => {
    if (!q.trim()) return setResults([]);
    const r = await fetch(`/api/support/faq?q=${encodeURIComponent(q.trim())}`);
    if (r.ok) setResults(((await r.json()) as { results: FaqResult[] }).results);
  }, [q]);

  const submit = async () => {
    if (submitting) return;
    setStatus(null);
    if (!subject.trim() || !body.trim()) {
      return setStatus({ text: 'Заполните тему и описание', role: 'alert' });
    }
    setSubmitting(true);
    try {
      const r = await fetch('/api/support/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: subject.trim(), body: body.trim(), contact: contact.trim() || undefined }),
      });
      const data = (await r.json()) as { ok?: boolean; error?: string };
      setStatus(
        data.ok
          ? { text: 'Обращение создано — ответим в ближайшее время.', role: 'status' }
          : { text: data.error ?? 'ошибка', role: 'alert' },
      );
      if (data.ok) {
        setSubject('');
        setBody('');
        setContact('');
        void loadTickets();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHead code="product · support" title="Поддержка" description="Поиск по базе знаний и обращения в поддержку." />

      <Card label="База знаний">
        <div className="flex gap-2">
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void search()}
            placeholder="Например: как включить автоматизацию"
            className={`flex-1 ${INPUT_CLASS}`}
          />
          <Button variant="primary" onClick={search}>Найти</Button>
        </div>
        {results.length > 0 ? (
          <div className="mt-4 space-y-3">
            {results.map((r) => (
              <div key={r.question} className="rounded-lg border border-line bg-surface p-3">
                <p className="text-sm font-medium text-ink">{r.question}</p>
                <p className="mt-1 text-sm text-dim">{r.answer}</p>
              </div>
            ))}
          </div>
        ) : q.trim() && results.length === 0 ? (
          <p className="mt-3 text-sm text-dim">Ничего не нашли. Переформулируйте вопрос или создайте обращение ниже.</p>
        ) : null}
      </Card>

      <Card label="Обращение">
        {/* <form>: Enter в полях шлёт форму; кнопка type="submit" (a11y);
            submitting → disabled, guard от двойной отправки. */}
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field id="support-subject" label="Тема">
            <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Тема" className={TICKET_FIELD_CLASS} />
          </Field>
          <Field id="support-body" label="Описание">
            <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Опишите проблему" className={`h-24 resize-y ${TICKET_FIELD_CLASS}`} />
          </Field>
          <Field id="support-contact" label="Контакт (email/telegram, необязательно)">
            <input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="Контакт (email/telegram, необязательно)" className={TICKET_FIELD_CLASS} />
          </Field>
          <Button variant="primary" type="submit" loading={submitting}>Отправить</Button>
          {status ? <p role={status.role} className="text-sm text-dim">{status.text}</p> : null}
        </form>
      </Card>

      <Card label="Мои обращения">
        {tickets === null ? (
          <p className="text-sm text-dim">Загрузка…</p>
        ) : tickets.length === 0 ? (
          <p className="text-sm text-dim">Обращений пока нет. Если что-то не работает — напишите выше, ответ появится здесь.</p>
        ) : (
          <ul className="space-y-2">
            {tickets.map((t) => (
              <li key={t.id} className="rounded-lg border border-line bg-surface p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium text-ink">{t.subject}</span>
                  <span className="font-mono text-[11px] text-dim">{t.createdAt.slice(0, 16).replace('T', ' ')}</span>
                </div>
                <p className="mt-1 whitespace-pre-wrap text-sm text-dim">{t.body}</p>
                <span className={`mt-2 inline-block rounded px-1.5 py-0.5 text-[11px] ${
                  t.status === 'closed' ? 'bg-surface-2 text-dim' : 'bg-accent/15 text-accent'
                }`}>
                  {TICKET_STATUS[t.status] ?? t.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
