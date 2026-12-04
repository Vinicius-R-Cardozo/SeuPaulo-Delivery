import { useCallback, useEffect, useMemo, useState } from 'react';
import { Wallet, TrendingUp, Landmark, ExternalLink, CheckCircle2 } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { repository } from '@/services';
import type { DriverPayoutStatus, DriverTransfer, Order } from '@/types';
import { useToast } from '@/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { FullScreenLoader } from '@/components/ui/Spinner';
import { driverEarning } from '@/utils/driverPayout';
import { formatBRL } from '@/utils/format';
import { cn } from '@/utils/cn';

type Range = 'today' | 'week' | 'month';

const RANGES: { value: Range; label: string; days: number }[] = [
  { value: 'today', label: 'Hoje', days: 1 },
  { value: 'week', label: 'Semana', days: 7 },
  { value: 'month', label: 'Mês', days: 30 },
];

export function DriverEarnings() {
  const { profile } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState<Range>('week');
  const [transfers, setTransfers] = useState<Map<string, DriverTransfer>>(new Map());

  useEffect(() => {
    if (!profile) return;
    repository.getOrdersByDriver(profile.id).then((list) => {
      setOrders(list.filter((o) => o.status === 'delivered'));
      setLoading(false);
    });
    repository
      .getDriverTransfers(profile.id)
      .then((list) => setTransfers(new Map(list.map((t) => [t.orderId, t]))))
      .catch(() => {});
  }, [profile]);

  const filtered = useMemo(() => {
    const days = RANGES.find((r) => r.value === range)!.days;
    const since = Date.now() - days * 86400000;
    return orders.filter((o) => new Date(o.createdAt).getTime() >= since);
  }, [orders, range]);

  const total = filtered.reduce((s, o) => s + driverEarning(o), 0);

  if (loading) return <FullScreenLoader />;

  return (
    <div className="px-4 pt-4">
      <h1 className="display mb-4 text-2xl text-cream">Meus ganhos</h1>

      {/* Seletor de período */}
      <div className="mb-4 flex gap-2 rounded-xl border border-ink-3 bg-ink-2 p-1">
        {RANGES.map((r) => (
          <button
            key={r.value}
            onClick={() => setRange(r.value)}
            className={cn(
              'flex-1 rounded-lg py-2 text-sm font-medium transition-colors',
              range === r.value ? 'bg-amber text-ink' : 'text-cream-3',
            )}
          >
            {r.label}
          </button>
        ))}
      </div>

      <PayoutAccountCard />

      {/* Card total */}
      <div className="card mb-5 p-6 text-center">
        <span className="flex justify-center text-amber">
          <Wallet size={28} />
        </span>
        <p className="mt-3 font-mono text-4xl font-bold text-cream">{formatBRL(total)}</p>
        <p className="mt-1 flex items-center justify-center gap-1 text-sm text-cream-3">
          <TrendingUp size={14} className="text-success" />
          {filtered.length} {filtered.length === 1 ? 'entrega' : 'entregas'} no período
        </p>
      </div>

      {/* Detalhamento */}
      <h2 className="display mb-2 text-base text-cream">Detalhamento</h2>
      {filtered.length === 0 ? (
        <p className="py-8 text-center text-sm text-cream-3">Nenhuma entrega neste período.</p>
      ) : (
        <div className="space-y-2">
          {filtered.map((o) => (
            <div key={o.id} className="flex items-center justify-between rounded-lg border border-ink-3 bg-ink-2 px-4 py-3">
              <div>
                <p className="font-mono text-sm text-cream">{o.code}</p>
                <p className="text-xs text-cream-3">
                  {new Date(o.createdAt).toLocaleDateString('pt-BR')}
                </p>
              </div>
              <span className="text-right">
                <span className="block font-mono text-sm font-semibold text-amber">{formatBRL(driverEarning(o))}</span>
                <TransferLabel order={o} transfer={transfers.get(o.id)} />
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const TRANSFER_TEXT: Record<DriverTransfer['status'], { label: string; className: string }> = {
  sent: { label: 'Repassado', className: 'text-success' },
  pending: { label: 'A repassar', className: 'text-cream-3' },
  failed: { label: 'Repasse com problema', className: 'text-danger' },
};

function TransferLabel({ order, transfer }: { order: Order; transfer?: DriverTransfer }) {
  if (order.paymentMethod === 'cash') return <span className="block text-[11px] text-cream-3">Dinheiro</span>;
  if (!transfer) return null;
  const meta = TRANSFER_TEXT[transfer.status];
  return <span className={cn('block text-[11px]', meta.className)}>{meta.label}</span>;
}

/** Conta Stripe onde o entregador recebe seus repasses. */
function PayoutAccountCard() {
  const toast = useToast();
  const [status, setStatus] = useState<DriverPayoutStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  const refresh = useCallback(() => {
    repository
      .getDriverPayoutStatus()
      .then((s) => {
        setStatus(s);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  // Ao voltar do cadastro na Stripe, o app reaparece e confere a conta de novo.
  useEffect(() => {
    refresh();
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  const open = async (kind: 'onboarding' | 'dashboard') => {
    setOpening(true);
    try {
      const url =
        kind === 'onboarding'
          ? await repository.startDriverPayoutOnboarding()
          : await repository.openDriverPayoutDashboard();
      // Abrir uma janela depois de esperar o servidor é bloqueado pelos navegadores.
      // Na web, a Stripe devolve para o site; no app, o Capacitor leva o link ao navegador.
      window.location.assign(url);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setOpening(false);
    }
  };

  if (!status)
    return (
      <div className="card mb-5 p-4 text-sm text-cream-3">
        {error ?? 'Conferindo sua conta de recebimento…'}
      </div>
    );

  if (status.transfersEnabled)
    return (
      <div className="card mb-5 flex items-center gap-3 p-4">
        <CheckCircle2 size={22} className="shrink-0 text-success" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-cream">Conta de recebimento ativa</p>
          <p className="text-xs text-cream-3">Seus repasses por entrega caem nesta conta. Acompanhe os saques pela Stripe.</p>
        </div>
        <Button variant="ghost" size="sm" loading={opening} onClick={() => void open('dashboard')} rightIcon={<ExternalLink size={14} />}>
          Saques
        </Button>
      </div>
    );

  const started = status.hasAccount;
  const underReview = status.detailsSubmitted && status.pending === 0;
  return (
    <div className="card mb-5 space-y-3 border-amber/40 p-4">
      <div className="flex items-start gap-3">
        <Landmark size={22} className="mt-0.5 shrink-0 text-amber" />
        <div>
          <p className="text-sm font-semibold text-cream">
            {!started
              ? 'Cadastre sua conta para receber'
              : underReview
                ? 'Conta em análise pela Stripe'
                : 'Cadastro de recebimento incompleto'}
          </p>
          <p className="text-xs text-cream-3">
            {!started
              ? 'Cadastre uma conta na Stripe para receber seus repasses por entrega.'
              : underReview
                ? 'Seus dados foram enviados. Assim que a Stripe liberar, os repasses pendentes são feitos sozinhos.'
                : 'Faltam informações para liberar seus repasses. Eles ficam guardados até você concluir.'}
          </p>
        </div>
      </div>
      {!underReview && (
        <>
          <p className="text-xs text-cream-3">
            Se a Stripe pedir seu setor, selecione <strong>Serviços de entrega</strong> e informe sua renda mensal estimada.
          </p>
          <Button fullWidth loading={opening} onClick={() => void open('onboarding')} rightIcon={<ExternalLink size={16} />}>
            {started ? 'Continuar cadastro' : 'Cadastrar conta de recebimento'}
          </Button>
        </>
      )}
    </div>
  );
}
