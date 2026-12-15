import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import leftGlass from '@/assets/launch/left-glass.png';
import rightGlass from '@/assets/launch/right-glass.png';
import toastRays from '@/assets/launch/toast-rays.png';
import './native-launch.css';

const launchSplash = registerPlugin<{
  ready: () => Promise<void>;
  finish: () => Promise<void>;
}>('LaunchSplash');
type LaunchPhase = 'waiting' | 'playing' | 'holding' | 'leaving' | 'done';

const LaunchReady = createContext<((ready: boolean) => void) | null>(null);

/** Só libera a abertura quando a rota inicial tem algo para exibir. */
export function useLaunchReady(ready: boolean) {
  const signal = useContext(LaunchReady);
  useLayoutEffect(() => {
    if (ready) signal?.(true);
  }, [ready, signal]);
}

export function NativeLaunch({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [phase, setPhase] = useState<LaunchPhase>(() => {
    if (!enabled) return 'done';
    return Capacitor.isPluginAvailable('LaunchSplash') ? 'waiting' : 'playing';
  });
  const [routeReady, setRouteReady] = useState(false);
  const androidExit = useRef<Promise<void> | null>(null);
  const isAndroid = Capacitor.getPlatform() === 'android';
  const visible = phase !== 'done';

  useLayoutEffect(() => {
    document.documentElement.classList.remove('native-launching');
  }, []);

  useLayoutEffect(() => {
    if (enabled && isAndroid && !visible && Capacitor.isPluginAvailable('LaunchSplash')) {
      void launchSplash.finish().catch(() => {});
    }
  }, [enabled, isAndroid, visible]);

  useEffect(() => {
    if (phase !== 'waiting') return;
    let active = true;
    let frame = 0;
    const play = () => setPhase('playing');
    const onExit = () => {
      if (active) frame = window.requestAnimationFrame(play);
    };
    const timeout = window.setTimeout(play, 2_500);
    androidExit.current ??= launchSplash.ready();
    void androidExit.current.then(onExit, onExit);
    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };
  }, [phase]);

  useEffect(() => {
    if (phase === 'holding' && routeReady) setPhase('leaving');
  }, [phase, routeReady]);

  useEffect(() => {
    if (phase === 'waiting' || phase === 'done') return;

    // A rede pode demorar e a WebView pode omitir animationend. Nesse caso,
    // deixe o carregamento ou o erro da própria rota assumir a tela.
    const fallback = {
      playing: () => setPhase('holding'),
      holding: () => setPhase('leaving'),
      leaving: () => setPhase('done'),
    };
    const delay = { playing: 1700, holding: 3500, leaving: 750 };
    const timeout = window.setTimeout(fallback[phase], delay[phase]);
    return () => window.clearTimeout(timeout);
  }, [phase]);

  if (!enabled) return children;

  return (
    <>
      <div className="native-launch-content" inert={visible}>
        <LaunchReady.Provider value={setRouteReady}>{children}</LaunchReady.Provider>
      </div>
      {visible && (
        <div
          className="native-launch"
          data-phase={phase}
          data-android={isAndroid || undefined}
          role="img"
          aria-label="Seu Paulo Buteco"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && event.animationName === 'launch-exit') {
              setPhase('done');
            }
          }}
        >
          <div className="native-launch__glasses" aria-hidden="true">
            <img className="native-launch__glass native-launch__glass--left" src={leftGlass} alt="" />
            <img className="native-launch__glass native-launch__glass--right" src={rightGlass} alt="" />
            <img className="native-launch__rays" src={toastRays} alt="" />
          </div>
          <img
            className="native-launch__logo"
            src="/logo-light.png"
            alt=""
            onAnimationEnd={(event) => {
              if (event.animationName === 'launch-logo') {
                setPhase((current) => current === 'playing' ? 'holding' : current);
              }
            }}
          />
        </div>
      )}
    </>
  );
}
