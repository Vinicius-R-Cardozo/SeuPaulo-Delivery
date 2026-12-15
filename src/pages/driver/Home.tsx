import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Power, Package, Wallet, MapPin, Clock, CircleCheck } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useDriver } from '@/hooks/useDriver';
import { repository } from '@/services';
import { Modal } from '@/components/ui/Modal';
import { VehicleLabel } from './Vehicles';
import type { DeliveryOffer, DriverVehicle, Order } from '@/types';
import { Button } from '@/components/ui/Button';
import { FullScreenLoader } from '@/components/ui/Spinner';
import { EmptyState } from '@/components/ui/EmptyState';
import { OrderStatusBadge } from '@/components/ui/StatusBadge';
import { useToast } from '@/providers/ToastProvider';
import { driverEarning } from '@/utils/driverPayout';
import { formatBRL } from '@/utils/format';
import { RESTAURANT } from '@/data/restaurant';
import { cn } from '@/utils/cn';
import { ApplicationStatus } from './ApplicationStatus';

export function DriverHome() {
  const { profile } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const { driver, loading, setDriver } = useDriver();

  const [available, setAvailable] = useState<DeliveryOffer[]>([]);
  const [myOrders, setMyOrders] = useState<Order[]>([]);
  const [accepting, setAccepting] = useState<string | null>(null);

  const canViewOffers = driver?.status === 'approved' && driver.online;
  useEffect(() => {
    setAvailable([]);
    if (!canViewOffers) return;
    const unsub = repository.subscribeAvailableDeliveries(setAvailable);
    return unsub;
  }, [driver?.id, canViewOffers]);

  useEffect(() => {
    setMyOrders([]);
    if (!profile?.id) return;
    return repository.subscribeDriverOrders(profile.id, setMyOrders);
  }, [profile?.id]);

  const [checking, setChecking] = useState(false);
  const [choice, setChoice] = useState<'payout' | DriverVehicle[] | null>(null);
  const [selected, setSelected] = useState('');
  const toggleOnline = async () => {
    if (!driver || checking) return;
    setChecking(true);
    try {
      if (driver.online) {
        setDriver(await repository.setDriverOnline(driver.id, false));
        return;
      }
      const payout = await repository.getDriverPayoutStatus();
      if (!payout.transfersEnabled) {
        setChoice('payout');
        return;
      }
      const approved = (await repository.getDriverVehicles(driver.id)).filter(v => v.status === 'approved');
      setSelected(approved.length === 1 ? approved[0].id : '');
      setChoice(approved);
    } catch {
      toast.error('Não foi possível verificar a disponibilidade. Tente de novo.');
    } finally { setChecking(false); }
  };

  const goOnline = async () => {
    if (!driver || checking || !selected) return;
    setChecking(true);
    try {
      setDriver(await repository.setDriverOnline(driver.id, true, selected));
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setChecking(false);
      setChoice(null);
    }
  };

  const accept = async (order: DeliveryOffer) => {
    if (!profile) return;
    setAccepting(order.id);
    try {
      await repository.updateOrderStatus(order.id, 'accepted');
      toast.success(`Entrega ${order.code} aceita!`);
      navigate(`/entregador/entrega/${order.id}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setAccepting(null);
    }
  };

  if (loading) return <FullScreenLoader />;

  // Cadastro não aprovado → tela de acompanhamento da candidatura
  if (!driver || driver.status !== 'approved') {
    const fallback =
      driver?.status === 'rejected'
        ? 'rejected'
        : driver?.status === 'blocked'
          ? 'rejected'
          : 'under_analysis';
    return <ApplicationStatus fallbackStatus={fallback} />;
  }

  const myActive = myOrders.filter((o) => o.status !== 'delivered' && o.status !== 'cancelled');
  const since = Date.now() - 86_400_000;
  const todayEarnings = myOrders
    .filter((o) => o.status === 'delivered' && new Date(o.createdAt).getTime() >= since)
    .reduce((sum, o) => sum + driverEarning(o), 0);

  return (
    <div className="space-y-5 px-4 pt-4">
      {/* Status online */}
      <div
        className={cn(
          'card flex items-center justify-between p-4 transition-colors',
          driver.online && 'border-success/40 bg-success/5',
        )}
      >
        <div>
          <p className="flex items-center gap-2 font-semibold text-cream">
            <span
              className={cn(
                'h-2.5 w-2.5 rounded-full',
                driver.online ? 'bg-success' : 'bg-ink-5',
              )}
            />
            {driver.online ? 'Você está online' : 'Você está offline'}
          </p>
          <p className="text-xs text-cream-3">
            {checking ? 'Verificando…' : driver.online
              ? [driver.model, driver.vehicleType === 'bicicleta' ? driver.color : driver.plate].join(' · ')
              : 'Ative para receber entregas'}
          </p>
        </div>
        <button
          disabled={checking}
          onClick={toggleOnline}
          className={cn(
            'flex h-12 w-12 items-center justify-center rounded-full transition-colors',
            driver.online ? 'bg-success text-cream' : 'bg-ink-3 text-cream-3',
          )}
          aria-label={driver.online ? 'Ficar offline' : 'Ficar online'}
        >
          <Power size={22} />
        </button>
      </div>

      <Modal open={choice !== null} onClose={() => { if (!checking) setChoice(null); }}
        title={choice === 'payout' ? 'Ative sua conta de recebimento' : 'Qual veículo vai usar?'}>
        {choice === 'payout' ? (
          <div className="space-y-4">
            <p className="text-sm text-cream-3">Para ficar online, conclua o cadastro de recebimento em Ganhos e aguarde a liberação da Stripe.</p>
            <Button fullWidth onClick={() => navigate('/entregador/ganhos')}>Ir para Ganhos</Button>
          </div>
        ) : choice && choice.length === 0 ? (
          <div className="space-y-4">
            <p>Aguarde a aprovação de um veículo para fazer entregas.</p>
            <Button fullWidth onClick={() => navigate('/entregador/perfil')}>Ver meus veículos</Button>
          </div>
        ) : (
          <div className="space-y-3">
            {choice?.map(v => {
              const locked = myActive.length > 0 && driver.selectedVehicleId !== v.id;
              return <label key={v.id} className={cn('card flex items-center gap-3 border p-4',
                selected === v.id && 'border-amber', locked && 'opacity-50')}>
                <input type="radio" name="vehicle" className="h-5 w-5 shrink-0 accent-amber"
                  checked={selected === v.id} disabled={checking || locked} onChange={() => setSelected(v.id)} />
                <VehicleLabel vehicle={v} />
              </label>;
            })}
            {myActive.length > 0 && <p className="text-sm text-cream-3">Termine a entrega antes de trocar de veículo.</p>}
            <Button fullWidth disabled={!selected} loading={checking} onClick={goOnline}>Ficar online</Button>
          </div>
        )}
      </Modal>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-3">
        <Stat icon={<Wallet size={16} />} label="Hoje" value={formatBRL(todayEarnings)} />
        <Stat icon={<Package size={16} />} label="Entregas" value={String(driver.totalDeliveries)} />
        <Stat icon={<CircleCheck size={16} />} label="Nota" value={driver.rating > 0 ? driver.rating.toFixed(1) : '—'} />
      </div>

      {/* Entregas em andamento */}
      {myActive.length > 0 && (
        <section>
          <h2 className="display mb-2 text-lg text-cream">Em andamento</h2>
          <div className="space-y-2">
            {myActive.map((o) => (
              <button
                key={o.id}
                onClick={() => navigate(`/entregador/entrega/${o.id}`)}
                className="card flex w-full items-center gap-3 p-4 text-left transition-colors hover:border-ink-5"
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-amber/15 text-lg">
                  🛵
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-sm font-semibold text-cream">{o.code}</p>
                  <p className="truncate text-xs text-cream-3">
                    {o.address ? `${o.address.street}, ${o.address.number}` : 'Retirada'}
                  </p>
                </div>
                <OrderStatusBadge status={o.status} />
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Pedidos disponíveis */}
      <section>
        <h2 className="display mb-2 text-lg text-cream">Pedidos disponíveis</h2>
        {!driver.online ? (
          <EmptyState emoji="😴" title="Você está offline" description="Fique online para ver os pedidos." />
        ) : available.length === 0 ? (
          <EmptyState emoji="📭" title="Nenhum pedido agora" description="Entregas de outros clientes aparecem aqui assim que a loja confirma o pedido." />
        ) : (
          <div className="space-y-3">
            {available.map((o) => (
              <div key={o.id} className="card p-4">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-sm font-semibold text-cream">{o.code}</span>
                  <span className="font-mono text-sm font-bold text-amber">
                    {formatBRL(driverEarning(o))}
                  </span>
                </div>
                <div className="mt-3 space-y-2 text-sm">
                  <p className="flex items-start gap-2 text-cream-3">
                    <MapPin size={15} className="mt-0.5 shrink-0 text-brand-2" />
                    <span>
                      <span className="font-medium text-cream">Retirar:</span> {RESTAURANT.name}
                    </span>
                  </p>
                  <p className="flex items-center gap-2 text-xs text-cream-3">
                    <Clock size={13} /> ~{o.etaMinutes ?? 15} min
                  </p>
                  <p className="text-xs text-cream-3">O endereço aparece ao aceitar a entrega.</p>
                </div>
                <div className="mt-3 flex gap-2">
                  <Button variant="ghost" fullWidth size="sm" disabled>
                    Recusar
                  </Button>
                  <Button
                    variant="amber"
                    fullWidth
                    size="sm"
                    disabled={myActive.length > 0}
                    loading={accepting === o.id}
                    onClick={() => accept(o)}
                  >
                    Aceitar entrega
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="card flex flex-col gap-1 p-3">
      <span className="text-cream-3">{icon}</span>
      <span className="font-mono text-lg font-bold text-cream">{value}</span>
      <span className="text-[11px] text-cream-3">{label}</span>
    </div>
  );
}

