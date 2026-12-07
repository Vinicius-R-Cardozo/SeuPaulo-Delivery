-- The app subscribes to its own notifications using the existing SELECT policies.
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notifications') then
    alter publication supabase_realtime add table public.notifications;
  end if;
end $$;

-- Staff who also order as customers must not see their own unpaid orders in the panel.
create view public.restaurant_orders with (security_invoker = true) as
select o.* from public.orders o
where (select public.is_admin()) and (
  o.payment_method = 'cash' or o.payment_status = 'approved'
  or (o.payment_status = 'refunded' and o.status in ('delivered', 'cancelled'))
);
revoke all on public.restaurant_orders from public, anon, authenticated;
grant select on public.restaurant_orders to authenticated;

-- Supports recent orders, chronological history and date ranges for the dashboard.
create index if not exists orders_created_id_idx on public.orders (created_at desc, id desc);

-- Keep search literal (including punctuation) and apply the filters before pagination.
create function public.restaurant_order_history(p_query text, p_type text, p_before_at timestamptz, p_before_id uuid)
returns setof public.restaurant_orders
language sql stable security invoker set search_path = '' as $$
  select o.* from public.restaurant_orders o
  where o.status in ('delivered', 'cancelled')
    and (p_before_at is null or (o.created_at, o.id) < (p_before_at, p_before_id))
    and (p_type = '' or o.fulfillment = p_type)
    and (p_query = '' or strpos(lower(o.code), lower(p_query)) > 0
                      or strpos(lower(o.customer_name), lower(p_query)) > 0)
  order by o.created_at desc, o.id desc
  limit 26
$$;

create view public.restaurant_customer_totals with (security_invoker = true) as
select customer_id, count(*) as orders_count, sum(total) as total
from public.restaurant_orders
where customer_id is not null and status <> 'cancelled'
group by customer_id;
revoke all on public.restaurant_customer_totals from public, anon, authenticated;
grant select on public.restaurant_customer_totals to authenticated;

create function public.restaurant_dashboard(p_timezone text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with days as (
    select (now() at time zone p_timezone)::date - n as day
    from generate_series(0, 6) n
  ), daily as (
    select d.day, count(o.id) as quantity, coalesce(sum(o.total), 0) as revenue
    from days d left join public.restaurant_orders o
      on o.created_at >= (d.day::timestamp at time zone p_timezone)
     and o.created_at < ((d.day + 1)::timestamp at time zone p_timezone)
     and o.status <> 'cancelled'
    group by d.day
  ), recent as (
    select id, code, customer_name as "customerName", created_at as "createdAt", total, status
    from public.restaurant_orders order by created_at desc, id desc limit 6
  )
  select jsonb_build_object(
    'todayCount', (select quantity from daily order by day desc limit 1),
    'todayRevenue', (select revenue from daily order by day desc limit 1),
    'customers', (select count(distinct customer_id) from public.restaurant_orders),
    'inDelivery', (select count(*) from public.restaurant_orders where status = 'on_the_way'),
    'last7Days', (select jsonb_agg(jsonb_build_object('day', day, 'revenue', revenue) order by day) from daily),
    'recent', coalesce((select jsonb_agg(to_jsonb(r) order by r."createdAt" desc, id desc) from recent r), '[]'::jsonb)
  )
$$;
revoke all on function public.restaurant_dashboard(text), public.restaurant_order_history(text,text,timestamptz,uuid)
  from public, anon;
grant execute on function public.restaurant_dashboard(text), public.restaurant_order_history(text,text,timestamptz,uuid)
  to authenticated;
