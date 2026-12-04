/**
 * Stripe.js no app. A Stripe exige carregar o script direto de js.stripe.com
 * (assim os dados do cartão nunca passam pelo nosso código).
 */

export interface StripeCardElement {
  mount(target: HTMLElement): void;
  destroy(): void;
  on(event: 'change', handler: (e: { complete: boolean; error?: { message: string } }) => void): void;
}

interface StripeElements {
  create(type: 'card', options?: Record<string, unknown>): StripeCardElement;
}

export interface StripeClient {
  elements(options?: Record<string, unknown>): StripeElements;
  confirmCardPayment(
    clientSecret: string,
    data: { payment_method: { card: StripeCardElement; billing_details?: { name?: string; email?: string } } },
  ): Promise<{ error?: { code?: string; type?: string; message?: string }; paymentIntent?: { status: string } }>;
}

declare global {
  interface Window {
    Stripe?: (key: string, options?: Record<string, unknown>) => StripeClient;
  }
}

const SCRIPT = 'https://js.stripe.com/v3/';
let loading: Promise<StripeClient> | null = null;

export function stripePublishableKey() {
  return import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY?.trim() || '';
}

/** Modo de teste da Stripe (pk_test_…): mostra atalhos para simular pagamento. */
export function stripeTestMode() {
  return stripePublishableKey().startsWith('pk_test_');
}

export function loadStripe(): Promise<StripeClient> {
  const key = stripePublishableKey();
  if (!key) return Promise.reject(new Error('Pagamento com cartão indisponível no momento.'));
  if (loading) return loading;
  loading = new Promise<StripeClient>((resolve, reject) => {
    const ready = () =>
      window.Stripe ? resolve(window.Stripe(key, { locale: 'pt-BR' })) : reject(new Error('Stripe indisponível.'));
    if (window.Stripe) return ready();
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.onload = ready;
    script.onerror = () => reject(new Error('Sem conexão com o pagamento. Verifique a internet.'));
    document.head.appendChild(script);
  }).catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}
