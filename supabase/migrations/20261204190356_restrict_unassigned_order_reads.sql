set local lock_timeout = '5s';

drop policy if exists "Read owned orders and available trips" on public.orders;
create policy "Read orders by ownership" on public.orders for select to authenticated using (
  customer_id = (select auth.uid())
  or (select public.is_admin())
  or (
    driver_id = (select auth.uid())
    and (status in ('delivered', 'cancelled') or (select public.is_active_driver()))
  )
);
