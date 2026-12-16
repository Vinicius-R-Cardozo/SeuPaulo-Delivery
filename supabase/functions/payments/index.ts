// Pagamentos do Seu Paulo Delivery com a Stripe.
//
// Rotas (todas POST):
//   /payments            ações do app com o token do usuário: start, sync, driver-onboarding,
//                        driver-status, driver-dashboard
//   /payments/webhook    eventos assinados pela Stripe
//   /payments/process    worker chamado pelo pg_cron (repasses aos entregadores e estornos)
//
// Segredos: STRIPE_SECRET_KEY no sandbox, STRIPE_LIVE_SECRET_KEY em produção,
// e STRIPE_WEBHOOK_SECRET do destino do ambiente.
// Opcionais: STRIPE_CONNECT_RETURN_URL e STRIPE_DRIVER_BUSINESS_URL.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.116.0';
import Stripe from 'npm:stripe@23.2.0';

const STRIPE_API = 'https://api.stripe.com';
const STRIPE_V2_VERSION = '2026-10-28.preview';
const PIX_EXPIRES_SECONDS = 30 * 60;
const RETURN_URL_DEFAULT = 'https://www.seupaulobuteco.com.br/delivery/recebimentos';
const webhookCrypto = Stripe.createSubtleCryptoProvider();

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function env(key: string) {
  const value = Deno.env.get(key)?.trim();
  if (!value) throw new Error('Configuração ausente: ' + key);
  return value;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

class UserError extends Error {}

/* ------------------------------------------------------------------ Stripe */

type StripeError = { error?: { message?: string; code?: string; type?: string } };

function stripeSecretKey() {
  const liveKey = Deno.env.get('STRIPE_LIVE_SECRET_KEY')?.trim();
  if (!liveKey) return env('STRIPE_SECRET_KEY');
  if (!/^(sk|rk)_live_/.test(liveKey)) throw new Error('Configuração ausente ou inválida: STRIPE_LIVE_SECRET_KEY');
  return liveKey;
}

function stripeLivemode() {
  return /^(sk|rk)_live_/.test(stripeSecretKey());
}

// Codifica objetos aninhados no formato da API v1 (a[b][c]=x, a[0]=y).
function form(params: Record<string, unknown>, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) value.forEach((item, i) =>
      typeof item === 'object' ? form(item as Record<string, unknown>, `${name}[${i}]`, out) : out.append(`${name}[${i}]`, String(item)));
    else if (typeof value === 'object') form(value as Record<string, unknown>, name, out);
    else out.append(name, String(value));
  }
  return out;
}

async function stripe<T = Record<string, unknown>>(method: 'GET' | 'POST', path: string,
  params?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  // Duas chamadas iguais ao mesmo tempo (toque duplo): a Stripe devolve 409 para a segunda
  // enquanto a primeira não termina. Espera e repete; a resposta vem da primeira.
  for (let attempt = 0; ; attempt++) {
    try {
      return await stripeOnce<T>(method, path, params, idempotencyKey);
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!idempotencyKey || err.status !== 409 || attempt >= 4) throw e;
      await new Promise(resolve => setTimeout(resolve, 800 * (attempt + 1)));
    }
  }
}

async function stripeOnce<T>(method: 'GET' | 'POST', path: string,
  params?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const v2 = path.startsWith('/v2/');
  const headers: Record<string, string> = { Authorization: 'Bearer ' + stripeSecretKey() };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let url = STRIPE_API + path;
  let body: string | undefined;
  if (v2) {
    headers['Stripe-Version'] = STRIPE_V2_VERSION;
    if (method === 'POST') { headers['Content-Type'] = 'application/json'; body = JSON.stringify(params ?? {}); }
  } else if (method === 'POST') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = form(params ?? {}).toString();
  } else if (params) {
    url += '?' + form(params).toString();
  }
  const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20000) });
  const data = await response.json() as T & StripeError;
  if (!response.ok) {
    const err = new Error(data.error?.message || 'Stripe ' + response.status) as Error & { code?: string; status?: number };
    err.code = data.error?.code ?? data.error?.type;
    err.status = response.status;
    if (path === '/v2/core/accounts' || path === '/v2/core/account_links') {
      console.error('Stripe Connect', path, response.status, err.code, response.headers.get('request-id'));
    }
    throw err;
  }
  return data;
}

type PaymentIntent = {
  id: string; status: string; amount: number; currency: string; client_secret: string;
  metadata: Record<string, string>; latest_charge: string | { id: string } | null;
  last_payment_error: { message?: string; payment_method?: { type?: string } } | null;
  payment_method: string | { type?: string } | null;
  next_action: { type: string; pix_display_qr_code?: {
    data: string; expires_at: number; image_url_png: string; image_url_svg: string; hosted_instructions_url: string;
  } } | null;
};

/* --------------------------------------------------------------- Supabase */

function admin(): SupabaseClient {
  const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
  return createClient(env('SUPABASE_URL'), keys.default || Object.values(keys)[0] || env('SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { persistSession: false, autoRefreshToken: false } });
}

async function currentUser(db: SupabaseClient, request: Request) {
  const token = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) throw new UserError('Entre novamente.');
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) throw new UserError('Entre novamente.');
  return data.user;
}

/* ------------------------------------------------------- Pagamento do pedido */

type OrderRow = {
  id: string; code: string; customer_id: string; total: number; status: string;
  payment_method: string; payment_status: string; fulfillment: string;
};

function pixOf(intent: PaymentIntent) {
  const qr = intent.next_action?.pix_display_qr_code;
  return qr ? {
    data: qr.data, imageUrl: qr.image_url_png, hostedUrl: qr.hosted_instructions_url,
    expiresAt: new Date(qr.expires_at * 1000).toISOString(),
  } : null;
}

function methodOf(intent: PaymentIntent, fallback: string) {
  const pm = intent.payment_method;
  const type = typeof pm === 'object' && pm ? pm.type : intent.last_payment_error?.payment_method?.type;
  return type === 'pix' || type === 'card' ? type : fallback;
}

// Grava no banco o estado atual do PaymentIntent (fonte da verdade: a Stripe).
async function apply(db: SupabaseClient, intent: PaymentIntent, fallbackMethod = 'card') {
  const orderId = intent.metadata?.order_id;
  if (!orderId) return 'ignored';
  const charge = typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id ?? null;
  const { data, error } = await db.rpc('payments_apply_intent', {
    p_order_id: orderId, p_intent: intent.id, p_status: intent.status,
    p_method: methodOf(intent, fallbackMethod), p_charge: charge, p_amount_cents: intent.amount,
    p_failure: intent.status === 'requires_payment_method' ? intent.last_payment_error?.message ?? null : null,
    p_pix: pixOf(intent),
  });
  if (error) throw new Error('Falha ao gravar pagamento: ' + error.message);
  return data as string;
}

async function loadOwnOrder(db: SupabaseClient, userId: string, orderId: unknown) {
  if (typeof orderId !== 'string' || !/^[0-9a-f-]{36}$/i.test(orderId)) throw new UserError('Pedido inválido.');
  const { data } = await db.from('orders')
    .select('id,code,customer_id,total,status,payment_method,payment_status,fulfillment')
    .eq('id', orderId).maybeSingle();
  const order = data as OrderRow | null;
  if (!order || order.customer_id !== userId) throw new UserError('Pedido não encontrado.');
  return order;
}

async function existingIntent(db: SupabaseClient, orderId: string) {
  const { data, error } = await db.from('payments').select('provider_payment_id')
    .eq('order_id', orderId).eq('provider', 'stripe').maybeSingle();
  if (error) throw new Error('Falha ao consultar pagamento: ' + error.message);
  const id = data?.provider_payment_id as string | undefined;
  return id ? await stripe<PaymentIntent>('GET', '/v1/payment_intents/' + id, { expand: ['payment_method'] }) : null;
}

function describe(intent: PaymentIntent, method: string) {
  return {
    status: intent.status === 'succeeded' ? 'paid' : intent.status === 'processing' ? 'processing' : 'pending',
    pix: intent.next_action?.type === 'pix_display_qr_code' ? pixOf(intent) : null,
    clientSecret: method === 'card' ? intent.client_secret : null,
    error: intent.status === 'requires_payment_method' ? intent.last_payment_error?.message ?? null : null,
  };
}

async function startPayment(db: SupabaseClient, userId: string, body: Record<string, unknown>) {
  const order = await loadOwnOrder(db, userId, body.orderId);
  if (order.payment_status === 'approved') return { status: 'paid', pix: null, clientSecret: null, error: null };
  if (order.status !== 'received') throw new UserError('Este pedido não aceita mais pagamento.');
  const method = order.payment_method;
  if (method !== 'pix' && method !== 'card') throw new UserError('Pedido sem pagamento pelo app.');
  if (body.method !== undefined && body.method !== method) {
    throw new UserError('Use a forma de pagamento escolhida ao finalizar o pedido.');
  }

  const amount = Math.round(Number(order.total) * 100);
  let intent = await existingIntent(db, order.id);
  if (intent && intent.amount !== amount) throw new UserError('O valor do pedido mudou. Faça o pedido de novo.');
  if (!intent || intent.status === 'canceled') {
    const params = {
      amount, currency: 'brl',
      description: 'Seu Paulo Delivery · pedido ' + order.code,
      transfer_group: 'pedido-' + order.id,
      metadata: { order_id: order.id, order_code: order.code },
    };
    const key = 'order-intent-' + order.id + (intent ? '-' + intent.id : '');
    try {
      intent = await stripe<PaymentIntent>('POST', '/v1/payment_intents', {
        ...params, allowed_payment_method_types: [method],
      }, key);
    } catch (e) {
      if ((e as { code?: string }).code !== 'idempotency_error') throw e;
      // Recupera a intenção criada antes da restrição caso ela ainda não esteja gravada no banco.
      intent = await stripe<PaymentIntent>('POST', '/v1/payment_intents', {
        ...params, automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      }, key);
    }
  }
  if (intent.status === 'succeeded' || intent.status === 'processing') {
    await apply(db, intent, method);
    return describe(intent, method);
  }

  if (method === 'pix') {
    const qr = intent.next_action?.pix_display_qr_code;
    const fresh = qr && qr.expires_at * 1000 > Date.now();
    if (!fresh) {
      // A mesma tentativa (inclusive em duas telas) deve gerar um único código.
      const charge = typeof intent.latest_charge === 'string' ? intent.latest_charge : intent.latest_charge?.id;
      const previousAttempt = charge ?? qr?.expires_at ?? 'initial';
      intent = await stripe<PaymentIntent>('POST', `/v1/payment_intents/${intent.id}/confirm`, {
        payment_method_data: { type: 'pix' },
        payment_method_options: { pix: { expires_after_seconds: PIX_EXPIRES_SECONDS } },
      }, `pix-confirm-${intent.id}-${previousAttempt}`);
    }
  }
  await apply(db, intent, method);
  return describe(intent, method);
}

async function syncPayment(db: SupabaseClient, userId: string, body: Record<string, unknown>) {
  const order = await loadOwnOrder(db, userId, body.orderId);
  const intent = await existingIntent(db, order.id);
  if (!intent) return { status: order.payment_status === 'approved' ? 'paid' : 'pending', pix: null, clientSecret: null, error: null };
  await apply(db, intent, order.payment_method);
  return describe(intent, order.payment_method);
}

/* ---------------------------------------------------- Conta do entregador */

type V1Account = {
  id: string; details_submitted: boolean;
  capabilities?: Record<string, string>;
  requirements?: { currently_due?: string[]; past_due?: string[] };
};

async function driverAccount(db: SupabaseClient, driverId: string) {
  const { data, error } = await db.from('driver_payout_accounts').select('stripe_account_id')
    .eq('driver_id', driverId).eq('livemode', stripeLivemode()).maybeSingle();
  if (error) throw new Error('Falha ao consultar conta do entregador: ' + error.message);
  return data?.stripe_account_id as string | undefined;
}

async function requireDriver(db: SupabaseClient, userId: string) {
  const { data } = await db.from('drivers').select('id,status').eq('id', userId).maybeSingle();
  if (!data || data.status !== 'approved') throw new UserError('Só entregadores aprovados recebem pelo app.');
}

async function refreshDriverAccount(db: SupabaseClient, driverId: string, accountId: string) {
  const account = await stripe<V1Account>('GET', '/v1/accounts/' + accountId);
  const transfersEnabled = account.capabilities?.transfers === 'active';
  const due = [...new Set([...(account.requirements?.past_due ?? []), ...(account.requirements?.currently_due ?? [])])];
  const { error } = await db.rpc('payments_set_driver_account', {
    p_driver_id: driverId, p_account: accountId, p_transfers_enabled: transfersEnabled,
    p_details_submitted: account.details_submitted, p_due: due,
    p_livemode: stripeLivemode(),
  });
  if (error) throw new Error('Falha ao gravar conta do entregador: ' + error.message);
  return { hasAccount: true, transfersEnabled, detailsSubmitted: account.details_submitted, pending: due.length };
}

async function driverOnboarding(db: SupabaseClient, user: { id: string; email?: string }) {
  await requireDriver(db, user.id);
  let accountId = await driverAccount(db, user.id);
  if (!accountId) {
    const { data: profile } = await db.from('profiles').select('full_name').eq('id', user.id).maybeSingle();
    const businessUrl = Deno.env.get('STRIPE_DRIVER_BUSINESS_URL')?.trim();
    // No Brasil, receber transferências exige também a configuração de comerciante (card_payments).
    const created = await stripe<{ id: string }>('POST', '/v2/core/accounts', {
      contact_email: user.email,
      display_name: (profile?.full_name as string | undefined)?.slice(0, 100) || 'Entregador Seu Paulo',
      dashboard: 'express',
      identity: { country: 'br', entity_type: 'individual' },
      configuration: {
        merchant: { mcc: '4215', capabilities: { card_payments: { requested: true } } },
        recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
      },
      defaults: {
        currency: 'brl',
        locales: ['pt-BR'],
        profile: {
          product_description: 'Serviços de entrega de pedidos pelo Seu Paulo Delivery.',
          ...(businessUrl ? { business_url: businessUrl } : {}),
        },
        responsibilities: { fees_collector: 'application', losses_collector: 'application' },
      },
      metadata: { driver_id: user.id },
    }, 'driver-account-' + user.id);
    accountId = created.id;
    const { error } = await db.rpc('payments_set_driver_account', {
      p_driver_id: user.id, p_account: accountId, p_transfers_enabled: false, p_details_submitted: false, p_due: [],
      p_livemode: stripeLivemode(),
    });
    if (error) throw new Error('Falha ao gravar conta do entregador: ' + error.message);
  }
  const back = Deno.env.get('STRIPE_CONNECT_RETURN_URL')?.trim() || RETURN_URL_DEFAULT;
  const link = await stripe<{ url: string }>('POST', '/v2/core/account_links', {
    account: accountId,
    use_case: { type: 'account_onboarding', account_onboarding: {
      // Pede de uma vez tudo o que a conta vai precisar (não só o que vence agora).
      collection_options: { fields: 'eventually_due' },
      refresh_url: back + '?refazer=1', return_url: back,
    } },
  });
  return { url: link.url };
}

async function driverStatus(db: SupabaseClient, userId: string) {
  const accountId = await driverAccount(db, userId);
  if (!accountId) return { hasAccount: false, transfersEnabled: false, detailsSubmitted: false, pending: 0 };
  return refreshDriverAccount(db, userId, accountId);
}

async function driverDashboard(db: SupabaseClient, userId: string) {
  const accountId = await driverAccount(db, userId);
  if (!accountId) throw new UserError('Cadastre sua conta de recebimento primeiro.');
  const link = await stripe<{ url: string }>('POST', `/v1/accounts/${accountId}/login_links`);
  return { url: link.url };
}

/* ------------------------------------------------------------------ Webhook */

async function webhook(db: SupabaseClient, request: Request) {
  const signature = request.headers.get('stripe-signature');
  if (!signature) return new Response(null, { status: 400 });
  const signingSecret = env('STRIPE_WEBHOOK_SECRET');
  const rawBody = new Uint8Array(await request.arrayBuffer());
  let event: Stripe.Event;
  try {
    event = await Stripe.webhooks.constructEventAsync(rawBody, signature, signingSecret, undefined, webhookCrypto);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (event.livemode !== stripeLivemode()) return new Response(null, { status: 400 });
  if (event.type === 'account.updated') {
    const object = event.data.object;
    const { data, error } = await db.from('driver_payout_accounts').select('driver_id')
      .eq('stripe_account_id', object.id).eq('livemode', event.livemode).maybeSingle();
    if (error) throw new Error('Falha ao consultar conta do entregador: ' + error.message);
    if (data) await refreshDriverAccount(db, data.driver_id as string, object.id);
    return json({ received: true });
  }
  const object = event.data.object;
  if (object.object === 'payment_intent' && object.metadata?.order_id) {
    // Usa o estado atual do pagamento mesmo se os eventos chegarem fora de ordem.
    const intent = await stripe<PaymentIntent>('GET', '/v1/payment_intents/' + object.id, { expand: ['payment_method'] });
    await apply(db, intent);
  }
  return json({ received: true });
}

/* ------------------------------------------------------------------- Worker */

type TransferJob = {
  orderId: string; driverId: string; amount: number; attempts: number; code: string;
  charge: string | null; account: string | null; transfersEnabled: boolean;
};
type RefundJob = { orderId: string; paymentIntent: string; attempts: number };

async function runTransfer(db: SupabaseClient, job: TransferJob) {
  if (!job.account || !job.transfersEnabled) {
    await db.rpc('payments_finish_transfer', { p_order_id: job.orderId, p_result: 'waiting_account',
      p_error: 'Entregador ainda não liberou a conta de recebimento.' });
    return;
  }
  try {
    if (!job.charge) throw new Error('Cobrança do pedido não encontrada.');
    const transfer = await stripe<{ id: string }>('POST', '/v1/transfers', {
      amount: Math.round(Number(job.amount) * 100), currency: 'brl', destination: job.account,
      source_transaction: job.charge, transfer_group: 'pedido-' + job.orderId,
      description: 'Taxa de entrega · pedido ' + job.code,
      metadata: { order_id: job.orderId, driver_id: job.driverId },
    }, 'driver-transfer-' + job.orderId);
    await db.rpc('payments_finish_transfer', { p_order_id: job.orderId, p_result: 'sent', p_transfer: transfer.id });
  } catch (e) {
    const err = e as Error & { status?: number };
    // Erro definitivo da Stripe (4xx) depois de várias tentativas: marca como falha para o admin ver.
    const final = err.status && err.status < 500 && err.status !== 429 && job.attempts >= 8;
    await db.rpc('payments_finish_transfer', { p_order_id: job.orderId, p_result: final ? 'failed' : 'retry', p_error: err.message });
  }
}

async function runRefund(db: SupabaseClient, job: RefundJob) {
  try {
    const intent = await stripe<PaymentIntent>('GET', '/v1/payment_intents/' + job.paymentIntent);
    if (intent.status === 'succeeded') {
      const refund = await stripe<{ id: string; status: string }>('POST', '/v1/refunds', {
        payment_intent: intent.id, reason: 'requested_by_customer', metadata: { order_id: job.orderId },
      }, 'order-refund-' + job.orderId);
      await db.rpc('payments_finish_refund', {
        p_order_id: job.orderId, p_result: refund.status === 'failed' ? 'retry' : 'refunded', p_refund: refund.id });
    } else if (intent.status === 'canceled') {
      await db.rpc('payments_finish_refund', { p_order_id: job.orderId, p_result: 'canceled' });
    } else if (intent.status === 'processing') {
      await db.rpc('payments_finish_refund', { p_order_id: job.orderId, p_result: 'retry', p_error: 'Pagamento em processamento.' });
    } else {
      await stripe('POST', `/v1/payment_intents/${intent.id}/cancel`, { cancellation_reason: 'abandoned' });
      await db.rpc('payments_finish_refund', { p_order_id: job.orderId, p_result: 'canceled' });
    }
  } catch (e) {
    const err = e as Error & { status?: number };
    const final = err.status && err.status < 500 && err.status !== 429 && job.attempts >= 8;
    await db.rpc('payments_finish_refund', { p_order_id: job.orderId, p_result: final ? 'failed' : 'retry', p_error: err.message });
  }
}

async function authorizedWorker(request: Request) {
  const supplied = request.headers.get('x-order-live-secret') || '';
  if (!supplied || supplied.length > 512) return false;
  const fingerprint = Deno.env.get('ORDER_LIVE_WORKER_SECRET_SHA256');
  const raw = Deno.env.get('ORDER_LIVE_WORKER_SECRET');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(supplied));
  const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  return fingerprint ? hex === fingerprint : !!raw && supplied === raw;
}

// Revalida apenas contas online. Uma falha da Stripe não interrompe repasses ou estornos.
async function syncOnlineAccounts(db: SupabaseClient) {
  if (!stripeLivemode()) return;
  const { data, error } = await db.rpc('online_payouts_to_refresh');
  if (error) throw error;
  const results = await Promise.allSettled((data ?? []).map(
    (a: { driver_id: string; stripe_account_id: string }) =>
      refreshDriverAccount(db, a.driver_id, a.stripe_account_id),
  ));
  if (results.some(r => r.status === 'rejected')) console.warn('Falha ao atualizar recebimento de entregador online.');
}

async function processJobs(db: SupabaseClient) {
  const { data, error } = await db.rpc('payments_claim_jobs', { p_livemode: stripeLivemode() });
  if (error) throw new Error('Fila de pagamentos: ' + error.message);
  const { transfers, refunds } = data as { transfers: TransferJob[]; refunds: RefundJob[] };
  await Promise.all([...transfers.map(job => runTransfer(db, job)), ...refunds.map(job => runRefund(db, job))]);
  await syncOnlineAccounts(db).catch(() => console.warn('Falha ao consultar contas online.'));
  return json({ transfers: transfers.length, refunds: refunds.length });
}

/* -------------------------------------------------------------------- Rotas */

function paymentFailure(action: unknown, error: Error) {
  if (action === 'driver-onboarding') {
    if (/your account must be activated in order to create accounts/i.test(error.message)) {
      return 'O cadastro de recebimento depende da liberação do Seu Paulo na Stripe. Avise a equipe do restaurante.';
    }
    return 'Não foi possível abrir o cadastro de recebimento. Tente novamente mais tarde.';
  }
  if (action === 'driver-status' || action === 'driver-dashboard') {
    return 'Não foi possível consultar a conta de recebimento. Tente novamente mais tarde.';
  }
  return error.message.startsWith('Configuração ausente')
    ? 'Pagamentos indisponíveis no momento.'
    : 'Não foi possível concluir o pagamento. Tente de novo.';
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  let action: unknown;
  try {
    const db = admin();
    if (path.endsWith('/webhook')) return await webhook(db, request);
    if (path.endsWith('/process')) {
      if (!await authorizedWorker(request)) return new Response(null, { status: 403 });
      return await processJobs(db);
    }
    const user = await currentUser(db, request);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    action = body.action;
    switch (action) {
      case 'start': return json(await startPayment(db, user.id, body));
      case 'sync': return json(await syncPayment(db, user.id, body));
      case 'driver-onboarding': return json(await driverOnboarding(db, user));
      case 'driver-status': return json(await driverStatus(db, user.id));
      case 'driver-dashboard': return json(await driverDashboard(db, user.id));
      default: return json({ error: 'Ação inválida.' }, 400);
    }
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message });
    console.error('payments', (e as Error).message);
    return json({ error: paymentFailure(action, e as Error) }, 500);
  }
});
