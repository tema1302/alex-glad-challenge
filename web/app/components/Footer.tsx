import Link from 'next/link';
import { navGroups } from '../../data/nav';

// B26: гостю — короткий публичный футер; админу — сгруппированный по разделам,
// а не стена из ~55 ссылок подряд.
const PRIMARY = new Set(['/', '/dashboard', '/showcase', '/rag', '/blog/scout', '/settings']);

const PUBLIC_LINKS = [
  { href: '/demo', label: 'Демо' },
  { href: '/jira', label: 'Jira-задачи' },
  { href: '/style', label: 'Стиль' },
  { href: '/blog/pipeline', label: 'Pipeline' },
  { href: '/login', label: 'Войти' },
];

const linkClass = 'transition-colors duration-150 hover:text-ink';

export default function Footer({ isAdmin = false }: { isAdmin?: boolean }) {
  if (!isAdmin) {
    return (
      <footer className="mt-auto border-t border-line px-4 py-4 sm:px-5 sm:py-3">
        <nav aria-label="Публичные разделы" className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-dim">
          {PUBLIC_LINKS.map((it) => (
            <Link key={it.href} href={it.href} className={linkClass}>
              {it.label}
            </Link>
          ))}
        </nav>
      </footer>
    );
  }

  const flat = navGroups.flatMap((g) => g.items);
  const primary = flat.filter((it) => PRIMARY.has(it.href));

  return (
    <footer className="mt-auto border-t border-line px-4 py-4 sm:px-5 sm:py-3">
      {/* Мобильный подвал: 6 ключевых ссылок + сгруппированный полный список. */}
      <nav aria-label="Основные ссылки" className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-dim sm:hidden">
        {primary.map((it) => (
          <Link key={it.href} href={it.href} className={linkClass}>
            {it.label}
          </Link>
        ))}
      </nav>
      <details className="mt-2 sm:hidden">
        <summary className="cursor-pointer select-none font-mono text-[11px] text-dim hover:text-ink">
          все разделы · {flat.length}
        </summary>
        <nav aria-label="Все разделы" className="mt-2 grid gap-x-4 gap-y-2 font-mono text-[11px] text-dim">
          {navGroups.map((g) => (
            <div key={g.tag}>
              <p className="mb-0.5 uppercase tracking-wide text-dim/70">{g.tag}</p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                {g.items.map((it) => (
                  <Link key={it.href} href={it.href} className={linkClass}>
                    {it.label}
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </nav>
      </details>
      <nav
        aria-label="Разделы"
        className="hidden gap-x-6 gap-y-3 font-mono text-[11px] text-dim sm:grid sm:grid-cols-3 lg:grid-cols-4"
      >
        {navGroups.map((g) => (
          <div key={g.tag}>
            <p className="mb-1 uppercase tracking-wide text-dim/70">{g.tag}</p>
            <div className="flex flex-col gap-y-1">
              {g.items.map((it) => (
                <Link key={it.href} href={it.href} className={linkClass}>
                  {it.label}
                </Link>
              ))}
            </div>
          </div>
        ))}
      </nav>
    </footer>
  );
}
