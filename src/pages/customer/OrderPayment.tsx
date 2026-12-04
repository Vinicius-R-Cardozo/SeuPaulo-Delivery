import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Check, Copy, RefreshCw, ShieldCheck } from 'lucide-react';
import { useOrder } from '@/hooks/useOrders';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/providers/ToastProvider';
import { repository } from '@/services';
import { loadStripe, stripeTestMode, type StripeCardElement, type StripeClient } from '@/services/stripe';
import type { PaymentSession } from '@/types';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { FullScreenLoader, Spinner } from '@/components/ui/Spinner';
import { formatBRL } from '@/utils/format';
import { cn } from '@/utils/cn';

/** Pagamento do pedido dentro do app: Pix (QR / copia-e-cola) ou cartão. */
export function OrderPayment() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { order, loading } = useOrder(id);
  const paid = order?.id === id && order?.paymentStatus === 'approved';
  useEffect(() => {
    if (!paid || !id) return;
    toast.success('Pagamento confirmado! 🍻');
    navigate(`/app/pedido/${id}`, { replace: true });
  }, [paid, id, navigate, toast]);

  if (loading || (order && order.id !== id)) return <FullScreenLoader label="Carregando o pagamento…" />;
  if (!order)
    return (
      <EmptyState
        emoji="🤔"
        title="Pedido não encontrado"
        action={<Button onClick={() => navigate('/app/pedidos')}>Meus pedidos</Button>}
      />
    );
  if (order.status !== 'received' || paid)
    return (
      <EmptyState
        emoji={order.status === 'cancelled' ? '⚫' : '✅'}
        title={order.status === 'cancelled' ? 'Pedido cancelado' : 'Pedido já pago'}
        action={<Button onClick={() => navigate(`/app/pedido/${order.id}`, { replace: true })}>Ver pedido</Button>}
      />
    );
  if (order.paymentMethod !== 'pix' && order.paymentMethod !== 'card')
    return (
      <EmptyState
        title="Este pedido não tem pagamento pelo app"
        action={<Button onClick={() => navigate(`/app/pedido/${order.id}`, { replace: true })}>Ver pedido</Button>}
      />
    );

  return (
    <div className="pb-10 pt-4">
      <div className="mb-4 flex items-center gap-3 px-4">
        <button onClick={() => navigate(`/app/pedido/${order.id}`)} className="text-cream" aria-label="Voltar">
          <ArrowLeft size={22} />
        </button>
        <div>
          <h1 className="display text-2xl text-cream">Pagamento</h1>
          <p className="text-xs text-cream-3">Pedido {order.code}</p>
        </div>
        <span className="ml-auto font-mono text-lg font-bold text-cream">{formatBRL(order.total)}</span>
      </div>

      <div className="space-y-4 px-4">
        {order.paymentMethod === 'pix'
          ? <PixPanel key={order.id} orderId={order.id} />
          : <CardPanel key={order.id} orderId={order.id} total={order.total} />}

        <p className="flex items-start gap-2 text-xs text-cream-3">
          <ShieldCheck size={14} className="mt-0.5 shrink-0 text-success" />
          Pagamento processado pela Stripe. O restaurante só começa a preparar depois que o pagamento é
          confirmado. Se o pedido for cancelado, o valor volta para você.
        </p>
      </div>
    </div>
  );
}

/** Confere o pagamento a cada poucos segundos enquanto a tela está aberta. */
function usePaymentWatcher(orderId: string, active: boolean) {
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const tick = () => {
      if (document.visibilityState === 'visible') void repository.syncPayment(orderId).catch(() => {});
    };
    const timer = window.setInterval(tick, 5000);
    const onVisible = () => !stopped && tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [orderId, active]);
}

function PixPanel({ orderId }: { orderId: string }) {
  const toast = useToast();
  const [session, setSession] = useState<PaymentSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // Só a chamada mais recente atualiza a tela (evita que uma resposta antiga sobrescreva a nova).
  const latest = useRef(0);
  const generate = useCallback(() => {
    const call = ++latest.current;
    setError(null);
    setSession(null);
    repository
      .startPayment(orderId, 'pix')
      .then((s) => call === latest.current && setSession(s))
      .catch((e: Error) => call === latest.current && setError(e.message));
  }, [orderId]);

  useEffect(() => {
    generate();
    return () => {
      latest.current++;
    };
  }, [generate]);
  usePaymentWatcher(orderId, !!session);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  if (error)
    return (
      <div className="card space-y-3 p-4 text-center">
        <p className="text-sm text-cream">{error}</p>
        <Button variant="ghost" leftIcon={<RefreshCw size={16} />} onClick={generate}>
          Tentar de novo
        </Button>
      </div>
    );
  if (session?.status === 'processing' || session?.status === 'paid')
    return (
      <div className="card flex items-center justify-center gap-3 p-8 text-sm text-cream-3">
        <Spinner /> Confirmando o pagamento…
      </div>
    );
  if (!session?.pix)
    return (
      <div className="card flex items-center justify-center gap-3 p-8 text-sm text-cream-3">
        <Spinner /> Gerando o Pix…
      </div>
    );

  const pix = session.pix;
  const secondsLeft = Math.max(0, Math.ceil((new Date(pix.expiresAt).getTime() - now) / 1000));
  const expired = secondsLeft === 0;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pix.data);
      setCopied(true);
      toast.success('Código Pix copiado!');
      setTimeout(() => setCopied(false), 2500);
    } catch {
      toast.error('Não deu para copiar. Toque e segure o código para copiar.');
    }
  };

  return (
    <div className="card space-y-4 p-4">
      <ol className="space-y-1 text-sm text-cream-3">
        <li>1. Copie o código ou leia o QR no app do seu banco.</li>
        <li>2. Confira o valor e pague.</li>
        <li>3. Volte aqui: a confirmação chega em segundos.</li>
      </ol>

      <div className={cn('mx-auto w-56 rounded-xl bg-white p-3', expired && 'opacity-30')}>
        <img src={pix.imageUrl} alt="QR Code do Pix" className="h-auto w-full" />
      </div>

      <Button fullWidth size="lg" onClick={copy} disabled={expired} leftIcon={copied ? <Check size={18} /> : <Copy size={18} />}>
        {copied ? 'Copiado!' : 'Copiar código Pix'}
      </Button>
      <p className="select-all break-all rounded-lg bg-ink-3 p-2 font-mono text-[11px] text-cream-3">{pix.data}</p>

      <div className="flex items-center justify-between text-xs">
        {expired ? (
          <span className="text-amber">Este Pix expirou.</span>
        ) : (
          <span className="flex items-center gap-2 text-cream-3">
            <Spinner /> Aguardando pagamento · expira em {Math.floor(secondsLeft / 60)}:
            {String(secondsLeft % 60).padStart(2, '0')}
          </span>
        )}
        {expired && (
          <button onClick={generate} className="font-semibold text-brand-2">
            Gerar novo Pix
          </button>
        )}
      </div>

      {stripeTestMode() && (
        <a
          href={pix.hostedUrl}
          target="_blank"
          rel="noreferrer"
          className="block rounded-lg border border-dashed border-amber/50 p-2 text-center text-xs text-amber"
        >
          Modo de teste: abrir a página da Stripe para simular o pagamento
        </a>
      )}
    </div>
  );
}

function CardPanel({ orderId, total }: { orderId: string; total: number }) {
  const { profile } = useAuth();
  const toast = useToast();
  const mountRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<StripeClient | null>(null);
  const cardRef = useRef<StripeCardElement | null>(null);
  const [ready, setReady] = useState(false);
  const [complete, setComplete] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  usePaymentWatcher(orderId, paying);

  useEffect(() => {
    let card: StripeCardElement | null = null;
    let cancelled = false;
    loadStripe()
      .then((stripe) => {
        if (cancelled || !mountRef.current) return;
        stripeRef.current = stripe;
        card = stripe.elements({ locale: 'pt-BR' }).create('card', {
          hidePostalCode: true,
          style: {
            base: {
              color: '#f7f2e8',
              fontSize: '16px',
              fontFamily: 'system-ui, sans-serif',
              iconColor: '#d8ccb6',
              '::placeholder': { color: '#8c817e' },
            },
            invalid: { color: '#ff7a7a', iconColor: '#ff7a7a' },
          },
        });
        card.on('change', (e) => {
          setComplete(e.complete);
          setFieldError(e.error?.message ?? null);
        });
        card.mount(mountRef.current);
        cardRef.current = card;
        setReady(true);
      })
      .catch((e: Error) => setError(e.message));
    return () => {
      cancelled = true;
      card?.destroy();
      cardRef.current = null;
    };
  }, []);

  const pay = async () => {
    const stripe = stripeRef.current;
    const card = cardRef.current;
    if (!stripe || !card) return;
    setPaying(true);
    setError(null);
    try {
      const session = await repository.startPayment(orderId, 'card');
      if (session.status === 'paid' || session.status === 'processing') return;
      if (!session.clientSecret) throw new Error('Não foi possível iniciar o pagamento.');
      const result = await stripe.confirmCardPayment(session.clientSecret, {
        payment_method: { card, billing_details: { name: profile?.fullName, email: profile?.email } },
      });
      if (result.error) {
        if (result.error.code === 'resource_missing' || result.error.type === 'invalid_request_error') {
          throw new Error('O pagamento com cartão está indisponível. Tente novamente mais tarde.');
        }
        throw new Error(result.error.message || 'Não foi possível confirmar o pagamento.');
      }
      // A tela muda sozinha quando o pedido aparece como pago; isto só acelera.
      await repository.syncPayment(orderId);
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      toast.error(message);
      setPaying(false);
    }
  };

  return (
    <div className="card space-y-4 p-4">
      <div>
        <p className="mb-2 text-sm font-semibold text-cream">Dados do cartão</p>
        <div
          ref={mountRef}
          className={cn(
            'min-h-[48px] rounded-xl border bg-ink-3 px-3 py-3.5',
            fieldError ? 'border-danger' : 'border-ink-4',
          )}
        />
        {!ready && !error && (
          <p className="mt-2 flex items-center gap-2 text-xs text-cream-3">
            <Spinner /> Carregando…
          </p>
        )}
        {fieldError && <p className="mt-2 text-xs text-danger">{fieldError}</p>}
      </div>

      {error && <p className="rounded-lg bg-danger/15 p-2 text-sm text-cream">{error}</p>}

      <Button fullWidth size="lg" onClick={pay} loading={paying} disabled={!ready || !complete || paying}>
        Pagar {formatBRL(total)}
      </Button>

      {stripeTestMode() && (
        <p className="rounded-lg border border-dashed border-amber/50 p-2 text-center text-xs text-amber">
          Modo de teste: use o cartão 4242 4242 4242 4242, qualquer validade futura e qualquer CVC.
        </p>
      )}
    </div>
  );
}
