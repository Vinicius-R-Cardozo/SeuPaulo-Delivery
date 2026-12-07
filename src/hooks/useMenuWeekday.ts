import { useEffect, useState } from 'react';
import type { Product } from '@/types';

const barDay = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Sao_Paulo',
  weekday: 'short',
});
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function currentWeekday() {
  return weekdays.indexOf(barDay.format(new Date()));
}

// Todas as mudanças de expediente da casa caem na hora cheia ou na meia hora.
const halfHour = 30 * 60_000;
const currentPeriod = () => Math.floor(Date.now() / halfHour);

export function useMenuPeriod() {
  const [period, setPeriod] = useState(currentPeriod);
  useEffect(() => {
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      setPeriod(currentPeriod());
      timer = window.setTimeout(refresh, halfHour - Date.now() % halfHour);
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return period;
}

export function isProductAvailableToday(product: Product, weekday = currentWeekday()) {
  return product.available && (product.availableWeekdays?.includes(weekday) ?? true);
}
