-- Pedido pago pelo app só é "recebido" para o cliente depois que o pagamento é confirmado.
-- Antes disso, o aviso pede o pagamento, e o e-mail de pedido recebido espera a confirmação.

create or replace function public.notify_new_order() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
begin
  insert into public.notifications(user_id, audience, title, body, order_id, read)
  values (new.customer_id, 'customer', 'Pedido ' || new.code,
    case when new.payment_method in ('pix','card') and new.payment_status <> 'approved'
      then 'Pedido criado! Falta só pagar pelo app para o restaurante receber. 💳'
      else 'Pedido recebido! Estamos preparando tudo. 🟡' end,
    new.id, false);
  return new;
end;
$function$;

create or replace function order_live.notify_order_email() returns trigger
language plpgsql security definer set search_path to '' as $function$
declare kind text; items jsonb;
begin
  if new.status = 'received' and (
       (tg_op = 'INSERT' and not (new.payment_method in ('pix','card') and new.payment_status <> 'approved'))
       or (tg_op = 'UPDATE' and new.payment_status = 'approved' and old.payment_status is distinct from 'approved')) then
    kind := 'order_received';
  elsif tg_op = 'UPDATE' and new.status = 'delivered' and old.status is distinct from new.status then
    kind := 'order_completed';
  else
    return null;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'name', left(coalesce(it.value->'product'->>'name', 'Item'), 180),
      'quantity', it.value->'quantity', 'unitPrice', it.value->'unitPrice'
    ) order by it.idx), '[]'::jsonb)
    into items
    from jsonb_array_elements(case jsonb_typeof(new.items) when 'array' then new.items else '[]'::jsonb end)
      with ordinality as it(value, idx);
  perform order_live.enqueue_email(new.customer_id, kind || ':' || new.id, kind, jsonb_build_object(
    'code', new.code, 'items', items, 'fulfillment', new.fulfillment, 'subtotal', new.subtotal,
    'deliveryFee', new.delivery_fee, 'discount', new.discount, 'total', new.total,
    'paymentMethod', new.payment_method));
  return null;
end
$function$;

drop trigger if exists order_transaction_email on public.orders;
create trigger order_transaction_email after insert or update of status, payment_status on public.orders
  for each row execute function order_live.notify_order_email();
