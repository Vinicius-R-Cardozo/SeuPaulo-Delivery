-- Keep the published deletion queue and defer deletion while a courier payout is outstanding.
set local lock_timeout = '5s';

alter table public.orders
  drop constraint orders_driver_is_not_customer,
  add constraint orders_driver_is_not_customer
    check (driver_id is null or driver_id is distinct from customer_id);

alter table public.driver_transfers
  alter column driver_id drop not null,
  drop constraint driver_transfers_driver_id_fkey,
  add constraint driver_transfers_driver_id_fkey
    foreign key (driver_id) references public.drivers(id) on delete set null;

-- A mesma regra governa o acionamento do worker e a reserva de uma exclusão.
create or replace view delivery_privacy.ready_account_deletions as
select d.id
from delivery_privacy.account_deletions d
where d.next_attempt_at <= now() and (d.lease_until is null or d.lease_until < now())
  and (d.erased_at is not null or (not exists (
    select from public.orders o where o.status not in ('delivered', 'cancelled')
      and (o.customer_id = d.user_id or o.driver_id = d.user_id)
  ) and not exists (
    select from public.driver_transfers t where t.driver_id = d.user_id and t.status = 'pending'
  )));


create or replace function public.request_delivery_account_deletion()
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

  -- Same lock order as the offer acceptance path.
  perform id from public.drivers where id = account_id for update;
  perform id from public.profiles where id = account_id and role in ('customer', 'driver') for update;
  if not found then raise insufficient_privilege; end if;

  select id into request_id from delivery_privacy.account_deletions where user_id = account_id;
  if request_id is not null then return request_id; end if;

  insert into delivery_privacy.account_deletions (user_id) values (account_id)
  returning id into request_id;
  update public.drivers set online = false where id = account_id and online;
  return request_id;
end $$;

create or replace function public.finish_delivery_account_deletion(p_lease uuid, p_result text)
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

  perform id from public.drivers where id = job.user_id for update;
  perform id from public.profiles where id = job.user_id for update;
  if exists (select from public.orders
       where status not in ('delivered','cancelled') and (customer_id = job.user_id or driver_id = job.user_id))
     or exists (select from public.driver_transfers where driver_id = job.user_id and status = 'pending')
     or exists (select from storage.objects where owner_id = job.user_id::text
       or (bucket_id = 'driver-docs' and split_part(name, '/', 1) = job.user_id::text)) then
    raise exception 'Há operações ou arquivos pendentes para a conta.';
  end if;

  select email into email_to_notify from auth.users where id = job.user_id;
  update public.order_items set notes = null
    where notes is not null and order_id in (select id from public.orders where customer_id = job.user_id);
  delete from order_live.devices
    where order_id in (select id from public.orders where customer_id = job.user_id);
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
