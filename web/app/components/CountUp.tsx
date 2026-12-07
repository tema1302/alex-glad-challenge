// Count-up цифр proof-бенда при появлении в вьюпорте (IntersectionObserver +
// rAF, ease-out cubic). Не числа (суффикс «+», «₽») сохраняются как есть.
// SSR/гидратация показывают финал; анимация пишет в textContent без setState на
// кадр. reduced-motion → значение показывается сразу. 0 deps.
'use client';

import { useEffect, useRef } from 'react';

export function CountUp({ value, className = '' }: { value: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const num = Number.parseInt(value, 10);
    if (!Number.isFinite(num)) {
      el.textContent = value;
      return;
    }
    const suffix = value.slice(String(num).length);
    const final = `${num}${suffix}`;
    // Первый кадр (и SSR) уже показывает финал — гидратация не расходится.
    el.textContent = final;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let raf = 0;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        const t0 = performance.now();
        const duration = 1100;
        const tick = (t: number): void => {
          const p = Math.min((t - t0) / duration, 1);
          const eased = 1 - Math.pow(1 - p, 3);
          el.textContent = `${Math.round(num * eased)}${suffix}`;
          if (p < 1) {
            raf = requestAnimationFrame(tick);
          } else {
            el.textContent = final;
            raf = 0;
          }
        };
        raf = requestAnimationFrame(tick);
      },
      { threshold: 0.4 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [value]);

  return (
    <span ref={ref} className={`tabular-nums ${className}`}>
      {value}
    </span>
  );
}
