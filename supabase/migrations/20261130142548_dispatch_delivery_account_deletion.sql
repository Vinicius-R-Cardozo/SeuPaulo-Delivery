-- A mesma regra governa o acionamento do worker e a reserva de uma exclusão.
create view delivery_privacy.ready_account_deletions as
select d.id
from delivery_privacy.account_deletions d
where d.next_attempt_at <= now() and (d.lease_until is null or d.lease_until < now())
  and (d.erased_at is not null or not exists (
    select from public.orders o where o.status not in ('delivered', 'cancelled')
      and (o.customer_id = d.user_id or o.driver_id = d.user_id)
  ));

revoke all on delivery_privacy.ready_account_deletions from public, anon, authenticated;

create or replace function public.claim_delivery_account_deletion()
returns table (lease uuid, request_id uuid, email text, files jsonb)
language sql security definer set search_path = '' as $$
  with candidate as (
    select d.id from delivery_privacy.account_deletions d
    where exists (select 1 from delivery_privacy.ready_account_deletions ready where ready.id = d.id)
    order by d.next_attempt_at, d.requested_at
    limit 1 for update of d skip locked
  ), claimed as (
    update delivery_privacy.account_deletions d
      set lease = gen_random_uuid(), lease_until = now() + interval '2 minutes'
      from candidate c where c.id = d.id
      returning d.*
  )
  select c.lease, c.id, c.notification_email,
    coalesce((
      select jsonb_agg(to_jsonb(file)) from (
        select o.bucket_id, o.name from storage.objects o
        where c.user_id is not null and (
          o.owner_id = c.user_id::text
          or (o.bucket_id = 'driver-docs' and split_part(o.name, '/', 1) = c.user_id::text)
        )
        order by o.bucket_id, o.name limit 100
      ) file
    ), '[]'::jsonb)
  from claimed c
$$;

create or replace function order_live.dispatch() returns void language plpgsql security definer set search_path='' as $$
declare endpoint text; secret text;
begin
  if not exists(select 1 from order_live.devices where pending and next_attempt<=now())
     and not exists(select 1 from order_live.push_queue where next_attempt<=now() or expires_at<=now())
     and not exists(select 1 from order_live.email_queue where (finished_at is null and next_attempt<=now())
       or created_at<now()-interval '7 days')
     and not exists(select 1 from delivery_privacy.ready_account_deletions) then return; end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name='order_live_worker_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name='order_live_worker_secret';
  if endpoint is not null and secret is not null then
    perform net.http_post(url:=endpoint,headers:=jsonb_build_object('x-order-live-secret',secret),body:='{}'::jsonb);
  end if;
end $$;
