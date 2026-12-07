// /operator — оператор расписания блогов (план §6 I6, мастер §6.6).
// Server-обёртка: флаг OPERATOR_ENABLED через isOperatorEnabled() (web/lib/server/env,
// сигнатура заморожена I5) → клиентский OperatorChat или заглушка «выключено».
// Страница и /api/operator закрыты middleware default-deny: в PUBLIC_PATHS НЕ добавлять.
import type { Metadata } from 'next';
import { isOperatorEnabled } from '../../lib/server/env';
import { Card } from '../components/ui/Card';
import { SectionHead } from '../components/ui/SectionHead';
import { OperatorChat } from './OperatorChat';

export const metadata: Metadata = { title: 'Оператор' };
export const dynamic = 'force-dynamic';

export default function OperatorPage() {
  return (
    <div className="space-y-6">
      <SectionHead
        code="operator · schedule"
        title="Оператор расписания"
        description="Диалоговое управление регулярными задачами блогов: показать, создать, изменить, выключить, удалить или запустить задачу. Опасные действия выполняются только через карточку подтверждения."
      />
      {isOperatorEnabled() ? (
        <OperatorChat />
      ) : (
        <Card label="оператор выключен" tone="warn">
          <p className="text-sm text-ink">Оператор выключен (OPERATOR_ENABLED=0)</p>
          <p className="mt-1 text-xs text-dim">Включите OPERATOR_ENABLED=1 в .env и перезапустите сервер.</p>
        </Card>
      )}
    </div>
  );
}
