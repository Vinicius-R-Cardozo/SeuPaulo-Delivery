-- Valor do motoboy por entrega (tabela do Seu Paulo, 02/12/2026):
--   até 4 km  -> R$ 5,00
--   acima de 4 km -> R$ 7,00
-- A distância é a mesma usada na taxa de entrega do cliente (linha reta do bar até o endereço).
-- O valor fica gravado no pedido na hora da compra e é o que vai para a conta Stripe do entregador.

alter table public.orders add column if not exists driver_payout numeric(10,2);

create or replace function payments_internal.driver_payout_for(p_fulfillment text, p_address jsonb)
returns numeric language plpgsql immutable set search_path = '' as $$
declare
  -- Mesmas coordenadas do bar usadas em place_order e em src/data/restaurant.ts.
  c_lat constant double precision := -19.9599330;
  c_lng constant double precision := -44.1999790;
  lat double precision := (p_address->>'lat')::double precision;
  lng double precision := (p_address->>'lng')::double precision;
  km double precision;
begin
  if p_fulfillment <> 'delivery' or lat is null or lng is null then return null; end if;
  km := 6371 * 2 * asin(sqrt(
    power(sin(radians(lat - c_lat) / 2), 2)
    + power(sin(radians(lng - c_lng) / 2), 2) * cos(radians(c_lat)) * cos(radians(lat))));
  return case when km <= 4 then 5.00 else 7.00 end;
end $$;

create or replace function payments_internal.set_driver_payout() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.driver_payout := payments_internal.driver_payout_for(new.fulfillment, new.address);
  return new;
end $$;
drop trigger if exists payments_set_driver_payout on public.orders;
create trigger payments_set_driver_payout before insert on public.orders
  for each row execute function payments_internal.set_driver_payout();

-- O repasse usa o valor do motoboy (pedidos antigos, sem o valor gravado, seguem com a taxa de entrega).
create or replace function payments_internal.after_order_status() returns trigger
language plpgsql security definer set search_path = '' as $$
declare pay public.payments; amount numeric;
begin
  if new.payment_method not in ('pix','card') then return null; end if;
  amount := coalesce(new.driver_payout, new.delivery_fee);
  if new.status = 'delivered' and new.fulfillment = 'delivery' and new.driver_id is not null
     and new.payment_status = 'approved' and amount > 0 then
    insert into public.driver_transfers(order_id, driver_id, amount)
    values (new.id, new.driver_id, amount) on conflict (order_id) do nothing;
  elsif new.status = 'cancelled' then
    select * into pay from public.payments where order_id = new.id and provider = 'stripe';
    if found and pay.provider_payment_id is not null then
      insert into public.payment_refunds(order_id, payment_intent, amount)
      values (new.id, pay.provider_payment_id, pay.amount) on conflict (order_id) do nothing;
    end if;
  end if;
  return null;
end $$;
