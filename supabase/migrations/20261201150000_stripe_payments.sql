-- Pagamentos pelo app com a Stripe: Pix e cartão, sem dinheiro nos pedidos novos.
-- O cliente paga a plataforma (Seu Paulo). Quando a entrega é confirmada, a taxa de
-- entrega é transferida para a conta Stripe do entregador (cobrança e transferência
-- separadas, com source_transaction, que é obrigatório no Brasil).
-- Pedidos antigos em dinheiro continuam válidos; só os novos precisam de Pix ou cartão.

create schema if not exists payments_internal;
revoke all on schema payments_internal from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. place_order aceita só Pix ou cartão
-- ---------------------------------------------------------------------------
do $migration$
declare
  entrypoint regprocedure := to_regprocedure('public.place_order(jsonb,text,uuid,text,text,numeric,uuid,numeric)');
  definition text;
  patched text;
begin
  if entrypoint is null then return; end if;
  definition := pg_get_functiondef(entrypoint);
  patched := regexp_replace(definition,
    $re$p_payment_method\s+not\s+in\s+\(\s*'pix'\s*,\s*'card'\s*,\s*'cash'\s*\)\s+then\s+raise\s+exception\s+'Forma de pagamento inválida\.'$re$,
    $new$p_payment_method not in ('pix', 'card') then raise exception 'Escolha Pix ou cartão: o pagamento é feito pelo app.'$new$);
  if patched = definition then raise exception 'Unexpected payment validation in place_order'; end if;
  execute patched;
end
$migration$;

-- ---------------------------------------------------------------------------
-- 2. Pagamentos (um PaymentIntent da Stripe por pedido)
-- ---------------------------------------------------------------------------
alter table public.payments
  add column if not exists stripe_charge_id text,
  add column if not exists pix_qr jsonb,
  add column if not exists failure_message text,
  add column if not exists updated_at timestamptz not null default now();
create unique index if not exists payments_one_stripe_per_order on public.payments(order_id) where provider = 'stripe';
create unique index if not exists payments_provider_payment_id on public.payments(provider_payment_id)
  where provider_payment_id is not null;
-- Só o servidor grava pagamentos; o cliente apenas lê os do próprio pedido.
drop policy if exists "payments: cliente registra intenção do próprio pedido" on public.payments;
revoke insert, update, delete on public.payments from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Contas de recebimento dos entregadores (Stripe Connect)
-- Tabela separada de drivers: o entregador pode editar a própria linha em drivers,
-- e não pode apontar o repasse para outra conta.
-- ---------------------------------------------------------------------------
create table if not exists public.driver_payout_accounts (
  driver_id uuid primary key references public.drivers(id) on delete cascade,
  stripe_account_id text not null unique,
  transfers_enabled boolean not null default false,
  details_submitted boolean not null default false,
  requirements_due text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.driver_payout_accounts enable row level security;
revoke all on public.driver_payout_accounts from anon, authenticated;
grant select on public.driver_payout_accounts to authenticated;
create policy "Entregador vê a própria conta de recebimento" on public.driver_payout_accounts
  for select to authenticated using (driver_id = (select auth.uid()) or public.is_admin());

-- ---------------------------------------------------------------------------
-- 4. Repasses da taxa de entrega
-- ---------------------------------------------------------------------------
create table if not exists public.driver_transfers (
  order_id uuid primary key references public.orders(id) on delete restrict,
  driver_id uuid not null references public.drivers(id) on delete restrict,
  amount numeric(10,2) not null check (amount > 0),
  status text not null default 'pending' check (status in ('pending','sent','failed')),
  stripe_transfer_id text,
  last_error text,
  attempts int not null default 0,
  next_attempt timestamptz not null default now(),
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index if not exists driver_transfers_driver on public.driver_transfers(driver_id, created_at desc);
create index if not exists driver_transfers_due on public.driver_transfers(next_attempt) where status = 'pending';
alter table public.driver_transfers enable row level security;
revoke all on public.driver_transfers from anon, authenticated;
grant select on public.driver_transfers to authenticated;
create policy "Entregador vê os próprios repasses" on public.driver_transfers
  for select to authenticated using (driver_id = (select auth.uid()) or public.is_admin());

-- ---------------------------------------------------------------------------
-- 5. Estornos e cancelamentos de cobrança (pedido cancelado)
-- O worker consulta o PaymentIntent: se foi pago, estorna; se não, cancela a cobrança.
-- ---------------------------------------------------------------------------
create table if not exists public.payment_refunds (
  order_id uuid primary key references public.orders(id) on delete restrict,
  payment_intent text not null,
  amount numeric(10,2) not null,
  status text not null default 'pending' check (status in ('pending','refunded','canceled','failed')),
  stripe_refund_id text,
  last_error text,
  attempts int not null default 0,
  next_attempt timestamptz not null default now(),
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index if not exists payment_refunds_due on public.payment_refunds(next_attempt) where status = 'pending';
alter table public.payment_refunds enable row level security;
revoke all on public.payment_refunds from anon, authenticated;
grant select on public.payment_refunds to authenticated;
create policy "Cliente vê o estorno do próprio pedido" on public.payment_refunds
  for select to authenticated using (
    public.is_admin() or exists (select 1 from public.orders o where o.id = order_id and o.customer_id = (select auth.uid())));

-- ---------------------------------------------------------------------------
-- 6. Regras no pedido
-- ---------------------------------------------------------------------------
create or replace function payments_internal.guard_order() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    -- auth.uid() nulo = servidor/SQL Editor (inclui os testes que montam pedidos antigos).
    if new.payment_method not in ('pix','card') and auth.uid() is not null then
      raise exception 'Escolha Pix ou cartão: o pagamento é feito pelo app.';
    end if;
  elsif new.status = 'confirmed' and old.status = 'received'
        and new.payment_method in ('pix','card') and new.payment_status <> 'approved' then
    raise exception 'Aguarde o pagamento do cliente para confirmar este pedido.';
  end if;
  return new;
end $$;
drop trigger if exists payments_guard_order on public.orders;
create trigger payments_guard_order before insert or update of status on public.orders
  for each row execute function payments_internal.guard_order();

create or replace function payments_internal.after_order_status() returns trigger
language plpgsql security definer set search_path = '' as $$
declare pay public.payments;
begin
  if new.payment_method not in ('pix','card') then return null; end if;
  if new.status = 'delivered' and new.fulfillment = 'delivery' and new.driver_id is not null
     and new.payment_status = 'approved' and new.delivery_fee > 0 then
    insert into public.driver_transfers(order_id, driver_id, amount)
    values (new.id, new.driver_id, new.delivery_fee) on conflict (order_id) do nothing;
  elsif new.status = 'cancelled' then
    select * into pay from public.payments where order_id = new.id and provider = 'stripe';
    if found and pay.provider_payment_id is not null then
      insert into public.payment_refunds(order_id, payment_intent, amount)
      values (new.id, pay.provider_payment_id, pay.amount) on conflict (order_id) do nothing;
    end if;
  end if;
  return null;
end $$;
drop trigger if exists payments_after_status on public.orders;
create trigger payments_after_status after update of status on public.orders
  for each row when (new.status is distinct from old.status)
  execute function payments_internal.after_order_status();

-- Pedido pago online que ficou sem pagamento: cancela depois de 40 min
-- (o QR do Pix vale 30 min). Um pagamento que chegue depois vira estorno.
create or replace function payments_internal.expire_unpaid() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('app.order_rpc', 'on', true);
  update public.orders
     set status = 'cancelled', updated_at = now(),
         status_history = coalesce(status_history, '[]'::jsonb)
           || jsonb_build_object('status', 'cancelled', 'at', now(), 'note', 'Pagamento não concluído a tempo')
   where status = 'received' and payment_method in ('pix','card') and payment_status <> 'approved'
     and created_at < now() - interval '40 minutes';
end $$;

-- ---------------------------------------------------------------------------
-- 7. Funções usadas só pela Edge Function "payments" (service_role)
-- ---------------------------------------------------------------------------
create or replace function public.payments_apply_intent(
  p_order_id uuid, p_intent text, p_status text, p_method text, p_charge text,
  p_amount_cents bigint, p_failure text default null, p_pix jsonb default null)
returns text language plpgsql security definer set search_path = '' as $$
declare o public.orders; pay_status text;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then return 'missing'; end if;
  if p_method not in ('pix','card') then p_method := o.payment_method; end if;
  pay_status := case
    when p_status = 'succeeded' then 'approved'
    when p_status = 'canceled' then 'failed'
    when p_failure is not null then 'failed'
    else 'pending' end;
  if p_status = 'succeeded' and p_amount_cents <> round(o.total * 100) then
    raise exception 'Valor pago (%) diferente do pedido (%).', p_amount_cents, round(o.total * 100);
  end if;

  insert into public.payments(order_id, amount, method, status, provider, provider_payment_id,
                              stripe_charge_id, pix_qr, failure_message, updated_at)
  values (o.id, o.total, p_method, pay_status, 'stripe', p_intent, p_charge, p_pix, p_failure, now())
  on conflict (order_id) where provider = 'stripe' do update set
    method = excluded.method,
    status = case when payments.status in ('approved','refunded') and excluded.status <> 'approved'
                  then payments.status else excluded.status end,
    provider_payment_id = excluded.provider_payment_id,
    stripe_charge_id = coalesce(excluded.stripe_charge_id, payments.stripe_charge_id),
    pix_qr = coalesce(excluded.pix_qr, payments.pix_qr),
    failure_message = excluded.failure_message,
    updated_at = now();

  if p_status = 'succeeded' then
    if o.status = 'cancelled' then
      -- Pagou depois do cancelamento: devolve o dinheiro.
      insert into public.payment_refunds(order_id, payment_intent, amount)
      values (o.id, p_intent, o.total)
      on conflict (order_id) do update set status = 'pending', next_attempt = now(), lease_until = null
        where payment_refunds.status <> 'refunded';
      return 'refund';
    end if;
    if o.payment_status <> 'approved' then
      update public.orders set payment_status = 'approved', payment_method = p_method, updated_at = now()
       where id = o.id;
      insert into public.notifications(user_id, audience, title, body, order_id)
      values (o.customer_id, 'customer', 'Pedido ' || o.code, 'Pagamento confirmado! O restaurante já recebeu seu pedido. ✅', o.id);
      insert into public.notifications(user_id, audience, title, body, order_id)
      select p.id, 'admin', 'Pedido ' || o.code, 'Novo pedido pago (' ||
             case p_method when 'pix' then 'Pix' else 'cartão' end || '). Confirme para a cozinha.', o.id
        from public.profiles p where p.role = 'admin';
    end if;
    return 'approved';
  end if;

  if pay_status = 'failed' and o.payment_status = 'pending' then
    update public.orders set payment_status = 'failed', updated_at = now() where id = o.id;
  elsif pay_status = 'pending' and o.payment_status = 'failed' then
    update public.orders set payment_status = 'pending', updated_at = now() where id = o.id;
  end if;
  return pay_status;
end $$;

create or replace function public.payments_set_driver_account(
  p_driver_id uuid, p_account text, p_transfers_enabled boolean, p_details_submitted boolean, p_due text[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.driver_payout_accounts(driver_id, stripe_account_id, transfers_enabled,
                                            details_submitted, requirements_due, updated_at)
  values (p_driver_id, p_account, p_transfers_enabled, p_details_submitted, coalesce(p_due, '{}'), now())
  on conflict (driver_id) do update set
    transfers_enabled = excluded.transfers_enabled,
    details_submitted = excluded.details_submitted,
    requirements_due = excluded.requirements_due,
    updated_at = now()
  where driver_payout_accounts.stripe_account_id = excluded.stripe_account_id;
  if p_transfers_enabled then
    update public.driver_transfers set next_attempt = now()
     where driver_id = p_driver_id and status = 'pending';
  end if;
end $$;

-- Reserva lotes de repasses e estornos para o worker (lease de 2 minutos).
create or replace function public.payments_claim_jobs() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare transfers jsonb; refunds jsonb;
begin
  with due as (
    select order_id from public.driver_transfers
     where status = 'pending' and next_attempt <= now() and (lease_until is null or lease_until < now())
     order by created_at limit 20 for update skip locked
  ), claimed as (
    update public.driver_transfers t set lease_until = now() + interval '2 minutes', attempts = attempts + 1
      from due where t.order_id = due.order_id
    returning t.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'orderId', c.order_id, 'driverId', c.driver_id, 'amount', c.amount, 'attempts', c.attempts,
           'code', o.code, 'charge', p.stripe_charge_id, 'account', a.stripe_account_id,
           'transfersEnabled', coalesce(a.transfers_enabled, false))), '[]'::jsonb)
    into transfers
    from claimed c
    join public.orders o on o.id = c.order_id
    left join public.payments p on p.order_id = c.order_id and p.provider = 'stripe'
    left join public.driver_payout_accounts a on a.driver_id = c.driver_id;

  with due as (
    select order_id from public.payment_refunds
     where status = 'pending' and next_attempt <= now() and (lease_until is null or lease_until < now())
     order by created_at limit 20 for update skip locked
  ), claimed as (
    update public.payment_refunds r set lease_until = now() + interval '2 minutes', attempts = attempts + 1
      from due where r.order_id = due.order_id
    returning r.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'orderId', c.order_id, 'paymentIntent', c.payment_intent, 'attempts', c.attempts)), '[]'::jsonb)
    into refunds from claimed c;

  return jsonb_build_object('transfers', transfers, 'refunds', refunds);
end $$;

create or replace function public.payments_finish_transfer(
  p_order_id uuid, p_result text, p_transfer text default null, p_error text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.driver_transfers set
    status = case p_result when 'sent' then 'sent' when 'failed' then 'failed' else 'pending' end,
    stripe_transfer_id = coalesce(p_transfer, stripe_transfer_id),
    sent_at = case when p_result = 'sent' then now() else sent_at end,
    last_error = case when p_result = 'sent' then null else left(p_error, 500) end,
    lease_until = null,
    -- Sem conta liberada: espera o cadastro (que reagenda na hora). Erro: tenta com intervalo crescente.
    next_attempt = case p_result
      when 'waiting_account' then now() + interval '6 hours'
      else now() + least(interval '6 hours', interval '1 minute' * power(2, least(attempts, 9))) end
  where order_id = p_order_id;
end $$;

create or replace function public.payments_finish_refund(
  p_order_id uuid, p_result text, p_refund text default null, p_error text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.payment_refunds set
    status = case when p_result in ('refunded','canceled','failed') then p_result else 'pending' end,
    stripe_refund_id = coalesce(p_refund, stripe_refund_id),
    done_at = case when p_result in ('refunded','canceled') then now() else done_at end,
    last_error = case when p_result in ('refunded','canceled') then null else left(p_error, 500) end,
    lease_until = null,
    next_attempt = now() + least(interval '6 hours', interval '1 minute' * power(2, least(attempts, 9)))
  where order_id = p_order_id;
  if p_result = 'refunded' then
    update public.payments set status = 'refunded', updated_at = now()
     where order_id = p_order_id and provider = 'stripe';
    update public.orders set payment_status = 'refunded', updated_at = now() where id = p_order_id;
  elsif p_result = 'canceled' then
    update public.payments set status = 'failed', updated_at = now()
     where order_id = p_order_id and provider = 'stripe' and status = 'pending';
  end if;
end $$;

revoke all on function public.payments_apply_intent(uuid,text,text,text,text,bigint,text,jsonb),
  public.payments_set_driver_account(uuid,text,boolean,boolean,text[]),
  public.payments_claim_jobs(),
  public.payments_finish_transfer(uuid,text,text,text),
  public.payments_finish_refund(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.payments_apply_intent(uuid,text,text,text,text,bigint,text,jsonb),
  public.payments_set_driver_account(uuid,text,boolean,boolean,text[]),
  public.payments_claim_jobs(),
  public.payments_finish_transfer(uuid,text,text,text),
  public.payments_finish_refund(uuid,text,text,text) to service_role;

-- ---------------------------------------------------------------------------
-- 8. Agendamentos: worker de repasses/estornos e expiração de pedidos não pagos
-- Usa a mesma URL e o mesmo segredo do worker order-live, já guardados no Vault.
-- ---------------------------------------------------------------------------
create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function payments_internal.dispatch() returns void
language plpgsql security definer set search_path = '' as $$
declare endpoint text; secret text;
begin
  if not exists (select 1 from public.driver_transfers where status = 'pending' and next_attempt <= now())
     and not exists (select 1 from public.payment_refunds where status = 'pending' and next_attempt <= now()) then
    return;
  end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'order_live_worker_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'order_live_worker_secret';
  if endpoint is null or secret is null then return; end if;
  perform net.http_post(
    url := regexp_replace(endpoint, '/functions/v1/order-live/?$', '/functions/v1/payments/process'),
    headers := jsonb_build_object('x-order-live-secret', secret, 'Content-Type', 'application/json'),
    body := '{}'::jsonb);
end $$;

do $$ begin
  perform cron.unschedule(jobname) from cron.job where jobname in ('seu-paulo-payments', 'seu-paulo-payments-expire');
end $$;
select cron.schedule('seu-paulo-payments', '10 seconds', 'select payments_internal.dispatch()');
select cron.schedule('seu-paulo-payments-expire', '* * * * *', 'select payments_internal.expire_unpaid()');
