-- Execute em um banco local com as migrações aplicadas e ON_ERROR_STOP habilitado.
begin;

insert into auth.users (id, email, raw_user_meta_data)
values ('023f19cd-2161-453e-a1ff-b886dfac9570', 'checkout-migrations@example.invalid',
        '{"role":"customer","full_name":"Cliente de teste"}');

insert into public.categories (id, slug, name)
values ('checkout-qa', 'pratos', 'Pratos') on conflict (slug) do nothing;

insert into public.products (id, category_slug, name, price)
values ('checkout-qa-item', 'pratos', 'Prato de teste', 25.00);

insert into public.addresses (id, user_id, street, number, neighborhood, city, state, lat, lng)
values ('9bb0284a-68e1-4b56-b4e9-5926694dc165', '023f19cd-2161-453e-a1ff-b886dfac9570',
        'Endereço de teste', '10', 'Angola', 'Betim', 'MG', -19.94194657, -44.1999790);

set local role authenticated;
select set_config('request.jwt.claim.sub', '023f19cd-2161-453e-a1ff-b886dfac9570', true);

do $tests$
declare
  customer_id constant uuid := '023f19cd-2161-453e-a1ff-b886dfac9570';
  address_id constant uuid := '9bb0284a-68e1-4b56-b4e9-5926694dc165';
  request_id constant uuid := '168d773a-e12b-492e-8a55-1dcbce08ac76';
  checkout_items constant jsonb := '[{"id":"checkout-line","productId":"checkout-qa-item","quantity":1,"addons":[]}]';
  order_row public.orders;
  retry_row public.orders;
begin
  if has_schema_privilege(current_user, 'payments_internal', 'USAGE') then
    raise exception 'O papel authenticated ganhou acesso ao schema privado de pagamentos.';
  end if;

  order_row := public.place_order(checkout_items, 'delivery', address_id, 'card',
                                  p_idempotency_key => request_id, p_expected_total => 33.19);
  retry_row := public.place_order(checkout_items, 'delivery', address_id, 'card',
                                  p_idempotency_key => request_id, p_expected_total => 33.19);
  if order_row.id is null or order_row.id is distinct from retry_row.id
     or order_row.customer_id is distinct from customer_id or order_row.total is distinct from 33.19
     or order_row.delivery_fee is distinct from 8.19 or order_row.driver_payout is distinct from 5.00
     or order_row.payment_status is distinct from 'pending' then
    raise exception 'O checkout principal calculou um valor incorreto ou perdeu a idempotência.';
  end if;

  begin
    perform public.place_order(checkout_items, 'delivery', address_id, 'pix',
                               p_expected_total => 1.00);
    raise exception 'O checkout aceitou um total incorreto.';
  exception when raise_exception then
    if sqlerrm not like 'Os preços mudaram desde que você montou o carrinho.%' then
      raise;
    end if;
  end;

  begin
    perform public.place_order(checkout_items, 'delivery', address_id, 'cash');
    raise exception 'O checkout aceitou pagamento em dinheiro.';
  exception when raise_exception then
    if sqlerrm <> 'Escolha Pix ou cartão: o pagamento é feito pelo app.' then
      raise;
    end if;
  end;

  begin
    insert into public.orders (code, customer_id, customer_name, items, fulfillment,
                               subtotal, total, payment_method)
    values ('CHECKOUT-QA-BYPASS', customer_id, 'Cliente de teste',
            '[{"product":{"id":"checkout-qa-item","name":"Prato de teste"}}]',
            'pickup', 25.00, 25.00, 'card');
    raise exception 'O banco com o RPC aceitou criação de pedido por inserção direta.';
  exception when insufficient_privilege then
    null;
  end;
end;
$tests$;

-- Recria apenas nesta transação a política antiga de um banco que ainda usa inserção direta.
reset role;
create policy "Checkout QA legacy insert" on public.orders for insert to authenticated
with check (
  customer_id = (select auth.uid()) and status = 'received' and driver_id is null
  and delivered_at is null and payment_status = 'pending' and driver_lat is null
  and driver_lng is null and driver_location_at is null
);
set local role authenticated;

do $legacy$
declare
  customer_id constant uuid := '023f19cd-2161-453e-a1ff-b886dfac9570';
  legacy_items constant jsonb := '[{"id":"checkout-line","product":{"id":"checkout-qa-item","name":"Prato de teste","price":25},"quantity":1}]';
  legacy_payout numeric;
begin
  insert into public.orders (code, customer_id, customer_name, items, fulfillment, address,
                             subtotal, delivery_fee, total, payment_method)
  values ('CHECKOUT-QA-LEGACY-NEAR', customer_id, 'Cliente de teste', legacy_items, 'delivery',
          '{"lat":-19.94194657,"lng":-44.1999790}', 25.00, 8.19, 33.19, 'pix')
  returning driver_payout into legacy_payout;
  if legacy_payout is distinct from 5.00 then
    raise exception 'Repasse legado de 2 km incorreto.';
  end if;

  insert into public.orders (code, customer_id, customer_name, items, fulfillment, address,
                             subtotal, delivery_fee, total, payment_method)
  values ('CHECKOUT-QA-LEGACY-FAR', customer_id, 'Cliente de teste', legacy_items, 'delivery',
          '{"lat":-19.91496692,"lng":-44.1999790}', 25.00, 12.99, 37.99, 'pix')
  returning driver_payout into legacy_payout;
  if legacy_payout is distinct from 7.00 then
    raise exception 'Repasse legado de 5 km incorreto.';
  end if;

  insert into public.orders (code, customer_id, customer_name, items, fulfillment,
                             subtotal, total, payment_method)
  values ('CHECKOUT-QA-PICKUP', customer_id, 'Cliente de teste', legacy_items, 'pickup',
          25.00, 25.00, 'card')
  returning driver_payout into legacy_payout;
  if legacy_payout is not null then
    raise exception 'Retirada gerou repasse de entregador.';
  end if;
end;
$legacy$;

rollback;
