import { useEffect, useState } from 'react';
import { getSupabase } from '@/services/supabase/client';

export type DeliveryStatus =
  | { status: 'open'; message: null }
  | { status: 'bar_closed' | 'delivery_closed'; message: string };

export function useDeliveryStatus() {
  const [status, setStatus] = useState<DeliveryStatus | null>(null);

  useEffect(() => {
    let active = true;
    let request: AbortController | undefined;

    async function refresh() {
      if (request || document.visibilityState === 'hidden') return;
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const { data, error } = await getSupabase()
          .rpc('get_delivery_status')
          .abortSignal(controller.signal)
          .single<DeliveryStatus>();
        if (error) throw error;
        if (active) setStatus(data);
      } catch {
        // Se a consulta falhar, o servidor ainda valida o horário no checkout.
        if (active) setStatus(null);
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    }

    void refresh();
    const interval = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      active = false;
      request?.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);

  return status;
}
