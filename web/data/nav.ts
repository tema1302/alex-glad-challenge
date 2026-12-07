// Группы навигации — единый источник для Header (app/components/Nav.tsx) и Footer
// (app/components/Footer.tsx). Группа = задача пользователя, а не модуль репозитория:
// обзор → знания → диалоги → telegram → контент → инструменты → сервисы.
// Public-данные, без сервер-импортов. `tag` — человеческий подзаголовок группы.
import type { ComponentType } from 'react';
import {
  IconDatabase,
  IconMessages,
  IconPlug,
  IconRss,
  IconSparkles,
  IconTelegram,
  IconBolt,
} from '../app/components/ui/icons';

export interface NavItem {
  href: string;
  label: string;
}

// icon — глиф группы для Sidebar/MobileNav (опционален; href/label/tag — контракт).
export const navGroups: Array<{
  tag: string;
  icon?: ComponentType<{ className?: string }>;
  items: NavItem[];
}> = [
  {
    tag: 'обзор',
    icon: IconSparkles,
    items: [
      { href: '/', label: 'Главная' },
      { href: '/dashboard', label: 'Dashboard' },
      { href: '/showcase', label: 'Витрина' },
      { href: '/projects', label: 'Проекты' },
      { href: '/notifications', label: 'Уведомления' },
    ],
  },
  {
    tag: 'знания',
    icon: IconDatabase,
    items: [
      { href: '/rag/ingest', label: 'Собрать базу' },
      { href: '/rag', label: 'RAG-обзор' },
      { href: '/rag/chat', label: 'Спросить базу' },
      { href: '/rag/chats', label: 'Чаты по базе' },
      { href: '/rag/index', label: 'Индекс' },
      { href: '/rag/index-tg', label: 'Индекс Telegram' },
      { href: '/course', label: 'Курс I2N #8' },
    ],
  },
  {
    tag: 'диалоги',
    icon: IconMessages,
    items: [
      { href: '/chat', label: 'Chat-агент' },
      { href: '/assistant', label: 'Ассистент' },
      { href: '/joker', label: 'Шутник' },
      { href: '/antonov', label: 'Антонов' },
    ],
  },
  {
    tag: 'telegram',
    icon: IconTelegram,
    items: [
      { href: '/telegram/publish', label: 'TG-постинг' },
      { href: '/tg/top', label: 'Топ каналов' },
      { href: '/tg/collect', label: 'Собрать канал' },
      { href: '/evolute', label: 'Evolute' },
    ],
  },
  {
    tag: 'контент',
    icon: IconRss,
    items: [
      { href: '/blog', label: 'Блоги' },
      { href: '/blog/settings', label: 'Студия' },
      { href: '/blog/news', label: 'Новости' },
      { href: '/blog/posts', label: 'Посты' },
      { href: '/blog/digest', label: 'Дайджест' },
      { href: '/blog/pipeline', label: 'Конвейер' },
      { href: '/blog/scout', label: 'Разведка тем' },
      { href: '/automation', label: 'Автопубликация' },
      { href: '/calendar', label: 'Календарь' },
    ],
  },
  {
    tag: 'инструменты',
    icon: IconPlug,
    items: [
      { href: '/mcp/tools', label: 'MCP-инструменты' },
      { href: '/mcp/call', label: 'Вызвать MCP' },
      { href: '/mcp/todos', label: 'Задачи MCP' },
      { href: '/agent', label: 'Агент' },
      { href: '/briefing', label: 'Сводка дня' },
      { href: '/summary', label: 'Итоги' },
      { href: '/admin/servers', label: 'Серверы' },
    ],
  },
  {
    tag: 'сервисы',
    icon: IconBolt,
    items: [
      { href: '/settings', label: 'Настройки' },
      { href: '/gamification', label: 'Геймификация' },
      { href: '/support', label: 'Поддержка' },
      { href: '/integrations', label: 'Интеграции' },
    ],
  },
];
