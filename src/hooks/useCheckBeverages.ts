import { useToast } from '@/providers/ToastProvider';
import { repository } from '@/services';
import type { Product } from '@/types';
import { isProductAvailableToday } from './useMenuWeekday';

/** Confere o catálogo atual antes de usar uma tela ou um pedido antigo. */
export function useCheckBeverages() {
  const toast = useToast();
  return async (products: Product[]) => {
    // Alguns snapshots de pedidos antigos só têm ID, nome e preço.
    const ids = new Set(products.filter(p => !p.categorySlug || p.categorySlug === 'bebidas').map(p => p.id));
    if (ids.size === 0) return true;
    try {
      const current = await Promise.all(Array.from(ids, id => repository.getProduct(id)));
      if (current.every(p => p && isProductAvailableToday(p))) return true;
      toast.error('Um dos itens está indisponível. As bebidas seguem o horário de funcionamento do bar.');
    } catch {
      toast.error('Não foi possível conferir a disponibilidade. Tente novamente.');
    }
    return false;
  };
}
