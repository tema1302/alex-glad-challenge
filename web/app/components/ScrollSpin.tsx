// Вращение содержимого пропорционально скроллу (hero-орбиты лендинга).
// rAF-тротлинг, passive-listener, prefers-reduced-motion — статики. will-change
// включается только пока контейнер в вьюпорте (композитный слой не живёт вечно).
// 0 deps.
'use client';

import { useEffect, useRef, type ReactNode } from 'react';

export function ScrollSpin({
  children,
  speed = 0.05,
  className = '',
}: {
  children: ReactNode;
  /** Градусов на пиксель скролла. */
  speed?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let raf = 0;
    let inView = false;
    const apply = (): void => {
      raf = 0;
      if (inView && el) el.style.transform = `rotate(${window.scrollY * speed}deg)`;
    };
    const onScroll = (): void => {
      if (!inView || raf) return;
      raf = requestAnimationFrame(apply);
    };

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        inView = entry.isIntersecting;
        el.style.willChange = inView ? 'transform' : 'auto';
        if (inView) {
          apply();
        } else if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
      },
      { threshold: 0 },
    );
    io.observe(el);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      io.disconnect();
      window.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [speed]);

  return (
    <div ref={ref} aria-hidden="true" className={className}>
      {children}
    </div>
  );
}
