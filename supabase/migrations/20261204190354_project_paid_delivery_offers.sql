-- Os motoristas disponíveis recebem apenas os dados necessários para aceitar uma oferta.
create function public.available_delivery_offers()
returns table (id uuid, code text, delivery_fee numeric, driver_payout numeric, eta_minutes integer)
language sql stable security definer set search_path = '' as $$
  select o.id, o.code, o.delivery_fee, o.driver_payout, o.eta_minutes
  from public.orders o
  where (select public.can_accept_delivery())
    and o.driver_id is null
    and o.customer_id <> (select auth.uid())
    and o.fulfillment = 'delivery'
    and o.status in ('confirmed', 'preparing', 'ready')
    and (o.payment_status = 'approved' or o.payment_method = 'cash')
  order by o.created_at, o.id;
$$;

revoke all on function public.available_delivery_offers() from public, anon, authenticated;
grant execute on function public.available_delivery_offers() to authenticated;

notify pgrst, 'reload schema';
