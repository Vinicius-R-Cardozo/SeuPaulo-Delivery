import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

export function useScreenEntry<T extends HTMLElement>() {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const screen = useRef<T>(null);
  const previousPath = useRef<string | null>(null);
  const animation = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    if (previousPath.current === pathname) return;
    const initialPage = previousPath.current === null && navigationType === 'POP';
    previousPath.current = pathname;
    animation.current?.cancel();
    animation.current = null;

    const element = screen.current;
    if (
      initialPage || !element?.animate ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) return;

    const keyframes = [{ transform: 'translateY(10px)' }, { transform: 'none' }];
    animation.current = element.animate(keyframes, {
      duration: 220,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });
  }, [navigationType, pathname]);

  return screen;
}
