-- O cliente ainda precisa consultar o próprio pedido para pagar ou tentar novamente.
-- Os demais leitores seguem sujeitos às permissões por papel já existentes.
create policy "Release online orders after payment" on public.orders
  as restrictive for select to authenticated
  using (
    customer_id = (select auth.uid())
    or payment_status = 'approved'
    or payment_method = 'cash'
    or (payment_status = 'refunded' and status in ('cancelled', 'delivered'))
  );

-- As permissões administrativas dessas tabelas também precisam respeitar a
-- visibilidade do pedido, inclusive em consultas diretas à API.
create policy "Released order items only" on public.order_items
  as restrictive for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_items.order_id));

create policy "Released delivery codes only" on public.order_delivery_codes
  as restrictive for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_delivery_codes.order_id));
