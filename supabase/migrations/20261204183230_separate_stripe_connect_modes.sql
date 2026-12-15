-- Os vínculos existentes foram criados com a Stripe de teste.
alter table public.driver_payout_accounts
  add column livemode boolean not null default false,
  drop constraint driver_payout_accounts_pkey,
  add primary key (driver_id, livemode);

create or replace function public.payments_set_driver_account(
  p_driver_id uuid, p_account text, p_transfers_enabled boolean, p_details_submitted boolean, p_due text[], p_livemode boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.driver_payout_accounts(driver_id, stripe_account_id, transfers_enabled,
                                            details_submitted, requirements_due, updated_at, livemode)
  values (p_driver_id, p_account, p_transfers_enabled, p_details_submitted, coalesce(p_due, '{}'), now(), p_livemode)
  on conflict (driver_id, livemode) do update set
    transfers_enabled = excluded.transfers_enabled,
    details_submitted = excluded.details_submitted,
    requirements_due = excluded.requirements_due,
    updated_at = now()
  where driver_payout_accounts.stripe_account_id = excluded.stripe_account_id;
  if p_transfers_enabled then
    update public.driver_transfers set next_attempt = now()
     where driver_id = p_driver_id and status = 'pending';
  end if;
end $$;

create or replace function public.payments_claim_jobs(p_livemode boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare transfers jsonb; refunds jsonb;
begin
  with due as (
    select order_id from public.driver_transfers
     where status = 'pending' and next_attempt <= now() and (lease_until is null or lease_until < now())
     order by created_at limit 20 for update skip locked
  ), claimed as (
    update public.driver_transfers t set lease_until = now() + interval '2 minutes', attempts = attempts + 1
      from due where t.order_id = due.order_id
    returning t.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'orderId', c.order_id, 'driverId', c.driver_id, 'amount', c.amount, 'attempts', c.attempts,
           'code', o.code, 'charge', p.stripe_charge_id, 'account', a.stripe_account_id,
           'transfersEnabled', coalesce(a.transfers_enabled, false))), '[]'::jsonb)
    into transfers
    from claimed c
    join public.orders o on o.id = c.order_id
    left join public.payments p on p.order_id = c.order_id and p.provider = 'stripe'
    left join public.driver_payout_accounts a on a.driver_id = c.driver_id and a.livemode = p_livemode;

  with due as (
    select order_id from public.payment_refunds
     where status = 'pending' and next_attempt <= now() and (lease_until is null or lease_until < now())
     order by created_at limit 20 for update skip locked
  ), claimed as (
    update public.payment_refunds r set lease_until = now() + interval '2 minutes', attempts = attempts + 1
      from due where r.order_id = due.order_id
    returning r.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'orderId', c.order_id, 'paymentIntent', c.payment_intent, 'attempts', c.attempts)), '[]'::jsonb)
    into refunds from claimed c;

  return jsonb_build_object('transfers', transfers, 'refunds', refunds);
end $$;

-- As assinaturas antigas continuam disponíveis durante a atualização da função.
create or replace function public.payments_set_driver_account(
  p_driver_id uuid, p_account text, p_transfers_enabled boolean, p_details_submitted boolean, p_due text[])
returns void language sql security definer set search_path = '' as $$
  select public.payments_set_driver_account(
    p_driver_id, p_account, p_transfers_enabled, p_details_submitted, p_due, false);
$$;

create or replace function public.payments_claim_jobs() returns jsonb
language sql security definer set search_path = '' as $$
  select public.payments_claim_jobs(false);
$$;

revoke all on function public.payments_set_driver_account(uuid,text,boolean,boolean,text[],boolean),
  public.payments_claim_jobs(boolean) from public, anon, authenticated;
grant execute on function public.payments_set_driver_account(uuid,text,boolean,boolean,text[],boolean),
  public.payments_claim_jobs(boolean) to service_role;
