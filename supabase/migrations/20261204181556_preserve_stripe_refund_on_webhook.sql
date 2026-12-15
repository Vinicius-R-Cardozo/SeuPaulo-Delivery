create or replace function public.payments_apply_intent(
  p_order_id uuid, p_intent text, p_status text, p_method text, p_charge text,
  p_amount_cents bigint, p_failure text default null, p_pix jsonb default null)
returns text language plpgsql security definer set search_path = '' as $$
declare o public.orders; pay_status text;
begin
  select * into o from public.orders where id = p_order_id for update;
  if not found then return 'missing'; end if;
  if o.payment_status = 'refunded' then return 'refunded'; end if;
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

create or replace function public.payments_finish_refund(
  p_order_id uuid, p_result text, p_refund text default null, p_error text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare order_payment_status text;
begin
  -- O webhook e o worker de estorno sempre bloqueiam o pedido primeiro.
  select payment_status into order_payment_status from public.orders
   where id = p_order_id for update;
  if not found or order_payment_status = 'refunded' then return; end if;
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

-- Corrige pagamentos que um webhook repetido marcou como aprovados após o estorno.
update public.payments p
   set status = 'refunded', updated_at = now()
  from public.orders o
  join public.payment_refunds r on r.order_id = o.id and r.status = 'refunded'
 where p.order_id = o.id and p.provider = 'stripe'
   and p.status = 'approved' and o.payment_status = 'refunded';
