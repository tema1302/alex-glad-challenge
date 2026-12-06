// Корневой layout. next-themes: 4 палитры (dark/light/sepia/neon) + режим system
// (prefers-color-scheme); дефолты владеет ThemeProvider (палитры — lib/shared/theme,
// значения цветов — globals.css). Класс темы ставится на <html> (в т.ч. анти-FOUC
// скриптом до первого кадра).
// Editorial-каркас: Header (Nav) сверху, main flex-1, Footer снизу (flex-col min-h-screen).
// Admin-auth (день 36): гость — урезанный хром (Nav без core-ссылок/статуса модели,
// БЕЗ Sidebar/Footer — те светят все защищённые маршруты); админ — полный каркас.
// Гостевая ветка main — БЕЗ контейнера (landing-v2): лендинг сам владеет секциями.
// Layout уже динамический (await headers() для nonce) — cookie-чтение кэш не ломает.
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { Manrope, IBM_Plex_Mono, Unbounded } from 'next/font/google';
import { ThemeProvider } from './components/ThemeProvider';
import { ToastProvider } from './components/ui/Toast';
import { PerfProbe } from './components/perf-probe';
import { CommandPalette } from './components/palette/CommandPalette';
import Nav from './components/Nav';
import { Sidebar } from './components/Sidebar';
import Footer from './components/Footer';
import { isAdminAuthed } from '../lib/server/session';
import './globals.css';

// Manrope — текстовый шрифт (variable, cyrillic); Unbounded — дисплейный для
// лендинга (--font-display); IBM Plex Mono остаётся моно-голосом данных/админки.
const manrope = Manrope({
  subsets: ['cyrillic', 'latin'],
  variable: '--font-sans',
  display: 'swap',
});

const plexMono = IBM_Plex_Mono({
  subsets: ['cyrillic', 'latin'],
  weight: ['400', '600'],
  variable: '--font-mono',
  display: 'swap',
});

const unbounded = Unbounded({
  subsets: ['cyrillic', 'latin'],
  variable: '--font-display',
  display: 'swap',
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.WEB_PUBLIC_ORIGIN?.trim() || 'http://127.0.0.1:3000'),
  title: 'Артемия Артель — AI-инженер',
  description:
    'AI-инженер: локальные LLM-агенты, RAG, MCP-серверы, TG-автоматизация — системы, собранные и доведённые до работающего состояния.',
};

// Viewport — отдельный export (Next 15 App Router). Без него мобильные браузеры
// рендерят виртуальный ~980px viewport → сайт выглядит как уменьшенный десктоп.
export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // nonce из middleware.ts — пробрасывается в next-themes prop `nonce`, чтобы anti-FOUC
  // inline-скрипт тоже покрывался CSP (иначе 1 residual violation под nonce-based политикой).
  const h = await headers();
  const nonce = h.get('x-nonce') ?? undefined;
  // Лендинг — full-bleed: его секции сами владеют max-w-6xl/px-5. В admin-ветке
  // обёртка layout иначе сжимает .lp в колонку и обрезает hero на мобиле.
  const pathname = h.get('x-pathname') ?? '';
  const isFullBleed = pathname === '/';
  const isAdmin = await isAdminAuthed();
  return (
    <html lang="ru" suppressHydrationWarning className={`${manrope.variable} ${plexMono.variable} ${unbounded.variable}`}>
      <body className="min-h-screen bg-bg font-sans text-ink antialiased">
        {/* B24: skip-link — первый Tab уводит к контенту, минуя навигацию. */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-dialog focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:text-ink focus:shadow-panel"
        >
          К содержимому
        </a>
        <ThemeProvider nonce={nonce}>
          <ToastProvider>
            <div className="flex min-h-screen flex-col">
              <Nav isAdmin={isAdmin} />
              <CommandPalette isAdmin={isAdmin} />
              {isAdmin ? (
                <>
                  <div className="flex min-w-0 flex-1">
                    <Sidebar />
                    {/* min-w-0 обязателен: иначе flex-item растягивается по min-content
                        длинного <pre>/таблицы и весь сайт получает горизонтальный скролл. */}
                    <main id="main-content" className="min-w-0 flex-1 px-3 py-4 sm:px-5 sm:py-6">
                      {isFullBleed ? (
                        children
                      ) : (
                        <div className="mx-auto min-w-0 max-w-6xl">{children}</div>
                      )}
                    </main>
                  </div>
                  <Footer isAdmin />
                </>
              ) : (
                <>
                  <main id="main-content" className="min-w-0 flex-1">{children}</main>
                  <Footer />
                </>
              )}
            </div>
          </ToastProvider>
        </ThemeProvider>
        <PerfProbe />
      </body>
    </html>
  );
}
