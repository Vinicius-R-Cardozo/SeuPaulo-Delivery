set local lock_timeout = '5s';

create schema delivery_privacy;
revoke all on schema delivery_privacy from public;

create table delivery_privacy.account_deletions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique,
  requested_at timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  erased_at timestamptz,
  notification_email text,
  lease uuid,
  lease_until timestamptz
);
alter table delivery_privacy.account_deletions enable row level security;

alter table public.orders alter column customer_id drop not null;
alter table public.orders drop constraint orders_customer_id_fkey;
alter table public.orders add constraint orders_customer_id_fkey
  foreign key (customer_id) references public.profiles(id) on delete set null;

create function public.request_delivery_account_deletion()
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  request_id uuid;
begin
  -- Exige verificação recente por senha, inclusive para o formulário externo.
  if account_id is null or not exists (
    select from jsonb_array_elements(coalesce(auth.jwt()->'amr','[]'::jsonb)) as method
    where method->>'method' = 'password'
      and to_timestamp((method->>'timestamp')::double precision) >= now() - interval '10 minutes'
  ) then
    raise insufficient_privilege using message = 'Confirme sua senha para solicitar a exclusão.';
  end if;

  perform id from public.profiles where id = account_id and role in ('customer', 'driver') for update;
  if not found then raise insufficient_privilege; end if;

  select id into request_id from delivery_privacy.account_deletions where user_id = account_id;
  if request_id is not null then return request_id; end if;

  insert into delivery_privacy.account_deletions (user_id) values (account_id)
  returning id into request_id;
  update public.drivers set online = false where id = account_id and online;
  return request_id;
end $$;

revoke all on function public.request_delivery_account_deletion() from public, anon, authenticated;
grant execute on function public.request_delivery_account_deletion() to authenticated;

create function delivery_privacy.guard_open_orders()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  account_ids uuid[];
begin
  if tg_op = 'INSERT' then
    if new.customer_id is null then raise not_null_violation using message = 'Informe o cliente do pedido.'; end if;
    account_ids := array[new.customer_id, new.driver_id];
  elsif new.driver_id is distinct from old.driver_id and new.driver_id is not null then
    account_ids := array[new.driver_id];
  else
    return new;
  end if;

  perform id from public.profiles where id = any(account_ids) order by id for share;
  if exists (select from delivery_privacy.account_deletions where user_id = any(account_ids)) then
    raise exception 'Não é possível abrir uma operação para uma conta com exclusão solicitada.';
  end if;
  return new;
end $$;

revoke all on function delivery_privacy.guard_open_orders() from public, anon, authenticated;
create trigger guard_account_deletion_orders before insert or update of driver_id on public.orders
  for each row execute function delivery_privacy.guard_open_orders();

create function delivery_privacy.can_upload_driver_documents()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform id from public.profiles where id = auth.uid() for share;
  return found and not exists (select from delivery_privacy.account_deletions where user_id = auth.uid());
end $$;

grant usage on schema delivery_privacy to authenticated;
revoke all on function delivery_privacy.can_upload_driver_documents() from public, anon, authenticated;
grant execute on function delivery_privacy.can_upload_driver_documents() to authenticated;
create policy "Driver document uploads require an active account"
  on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'driver-docs' or (select delivery_privacy.can_upload_driver_documents()));
create policy "Driver document replacements require an active account"
  on storage.objects as restrictive for update to authenticated
  using (bucket_id <> 'driver-docs' or (select delivery_privacy.can_upload_driver_documents()))
  with check (bucket_id <> 'driver-docs' or (select delivery_privacy.can_upload_driver_documents()));

create function public.claim_delivery_account_deletion()
returns table (lease uuid, request_id uuid, email text, files jsonb)
language sql security definer set search_path = '' as $$
  with candidate as (
    select d.id from delivery_privacy.account_deletions d
    where d.next_attempt_at <= now() and (d.lease_until is null or d.lease_until < now())
      and (d.erased_at is not null or not exists (
        select from public.orders o where o.status not in ('delivered', 'cancelled')
          and (o.customer_id = d.user_id or o.driver_id = d.user_id)
      ))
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

create function public.finish_delivery_account_deletion(p_lease uuid, p_result text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  job delivery_privacy.account_deletions%rowtype;
  email_to_notify text;
begin
  select * into job from delivery_privacy.account_deletions
    where lease = p_lease and lease_until > now() for update;
  if not found then return; end if;

  if p_result = 'retry' or p_result = 'files_removed' then
    if job.erased_at < now() - interval '7 days' then
      delete from delivery_privacy.account_deletions where id = job.id;
      return;
    end if;
    update delivery_privacy.account_deletions set
      lease = null, lease_until = null,
      next_attempt_at = now() + case when p_result = 'retry' then interval '5 minutes' else interval '0' end
      where id = job.id;
    return;
  end if;

  if p_result = 'notified' and job.erased_at is not null then
    delete from delivery_privacy.account_deletions where id = job.id;
    return;
  end if;

  if p_result is distinct from 'erase' or job.erased_at is not null then raise invalid_parameter_value; end if;

  perform id from public.profiles where id = job.user_id for update;
  if exists (select from public.orders
       where status not in ('delivered','cancelled') and (customer_id = job.user_id or driver_id = job.user_id))
     or exists (select from storage.objects where owner_id = job.user_id::text
       or (bucket_id = 'driver-docs' and split_part(name, '/', 1) = job.user_id::text)) then
    raise exception 'Há operações ou arquivos pendentes para a conta.';
  end if;

  select email into email_to_notify from auth.users where id = job.user_id;
  update public.order_items set notes = null
    where notes is not null and order_id in (select id from public.orders where customer_id = job.user_id);
  delete from public.order_delivery_codes
    where order_id in (select id from public.orders where customer_id = job.user_id);
  update kitchen_print.jobs
    set ticket = jsonb_build_object('code', ticket->'code')
    where order_id in (select id from public.orders where customer_id = job.user_id);
  update public.orders o set
    customer_id = null, customer_name = 'Conta excluída', customer_phone = null,
    address = null, change_for = null, idempotency_key = null,
    items = (select coalesce(jsonb_agg(item - 'notes' order by position), '[]'::jsonb)
      from jsonb_array_elements(o.items) with ordinality as entries(item, position))
    where customer_id = job.user_id;
  update public.orders set driver_id = null, driver_lat = null, driver_lng = null, driver_location_at = null
    where driver_id = job.user_id;
  delete from public.signup_verifications where lower(email) = lower(email_to_notify);
  delete from auth.users where id = job.user_id;

  if email_to_notify is null then
    delete from delivery_privacy.account_deletions where id = job.id;
  else
    update delivery_privacy.account_deletions set user_id = null, erased_at = now(),
      notification_email = email_to_notify, lease = null, lease_until = null, next_attempt_at = now()
    where id = job.id;
  end if;
end $$;

revoke all on function public.claim_delivery_account_deletion() from public, anon, authenticated;
revoke all on function public.finish_delivery_account_deletion(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_delivery_account_deletion() to service_role;
grant execute on function public.finish_delivery_account_deletion(uuid, text) to service_role;
