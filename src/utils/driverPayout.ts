import type { Order } from '@/types';

/**
 * Quanto o motoboy recebe pela entrega: até 4 km R$ 5,00; acima de 4 km R$ 7,00.
 * O valor é gravado no pedido pelo banco; pedidos antigos, sem ele, usam a taxa de entrega.
 */
export function driverEarning(order: Pick<Order, 'driverPayout' | 'deliveryFee'>): number {
  return order.driverPayout ?? order.deliveryFee;
}
