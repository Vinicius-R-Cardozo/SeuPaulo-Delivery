import { useLayoutEffect, useRef } from 'react';
import { Outlet, useLocation } from 'react-router-dom';

export function AppContent({ tabIndex, outletContext }: { tabIndex: number; outletContext?: unknown }) {
  const { pathname, search } = useLocation();
  const params = new URLSearchParams(search);
  params.delete('documento');
  params.delete('revisao');
  const pageSearch = params.toString();
  const scrollArea = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLElement>(null);
  const previousTab = useRef(tabIndex);

  useLayoutEffect(() => {
    scrollArea.current?.scrollTo({ top: 0, behavior: 'instant' });
  }, [pathname, pageSearch]);

  // Mantenha um único Outlet. Remontar a aba de saída reinicia suas consultas e assinaturas.
  useLayoutEffect(() => {
    const from = previousTab.current;
    previousTab.current = tabIndex;
    if (from === tabIndex || from < 0 || tabIndex < 0 ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const offset = tabIndex > from ? 12 : -12;
    const motion = content.current?.animate?.(
      [{ transform: `translateX(${offset}px)` }, { transform: 'none' }],
      { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    return () => motion?.cancel();
  }, [tabIndex]);

  return (
    <div className="app-content" ref={scrollArea}>
      <main className="grow" ref={content}><Outlet context={outletContext} /></main>
    </div>
  );
}
