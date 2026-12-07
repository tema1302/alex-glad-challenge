'use client';

// Tabs (ТЗ §5.4): строковые табы (превью компоузера: Рендер | HTML).
// ARIA-роли tablist/tab; активный таб — surface-2 + accent-маркер.
// B24: roving tabindex + стрелки/Home/End, aria-controls на панель по префиксу id.
import { useId, useRef } from 'react';

export interface TabItem {
  id: string;
  label: string;
}

export function Tabs({
  tabs,
  active,
  onChange,
  label,
  panelIdPrefix,
}: {
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
  label: string;
  /** Если задан, таб получает aria-controls={`${prefix}-${id}`} (id панели задаёт потребитель). */
  panelIdPrefix?: string;
}) {
  const baseId = useId().replace(/:/g, '');
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const move = (delta: number): void => {
    const index = Math.max(0, tabs.findIndex((t) => t.id === active));
    const next = (index + delta + tabs.length) % tabs.length;
    const target = tabs[next];
    if (target) {
      onChange(target.id);
      refs.current[target.id]?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex max-w-full flex-wrap gap-1 rounded-md border border-line bg-surface p-1 sm:inline-flex sm:flex-nowrap"
    >
      {tabs.map((t) => {
        const selected = t.id === active;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            id={`${baseId}-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelIdPrefix ? `${panelIdPrefix}-${t.id}` : undefined}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                e.preventDefault();
                move(1);
              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                e.preventDefault();
                move(-1);
              } else if (e.key === 'Home') {
                e.preventDefault();
                onChange(tabs[0]!.id);
                refs.current[tabs[0]!.id]?.focus();
              } else if (e.key === 'End') {
                e.preventDefault();
                const last = tabs[tabs.length - 1]!;
                onChange(last.id);
                refs.current[last.id]?.focus();
              }
            }}
            className={`shrink-0 whitespace-nowrap rounded-sm px-3 py-1 font-sans text-xs font-medium transition-colors duration-fast ease-system focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-dim ${
              selected ? 'bg-surface-2 text-accent' : 'text-dim hover:text-ink'
            }`}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}
