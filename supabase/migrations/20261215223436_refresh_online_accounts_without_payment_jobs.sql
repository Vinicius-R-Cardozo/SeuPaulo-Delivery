-- Acionar o mesmo worker quando apenas a revalidação da conta estiver pendente.
create or replace function payments_internal.dispatch()
returns void language plpgsql security definer set search_path = '' as $$
declare endpoint text; secret text;
begin
  if not exists (select 1 from public.driver_transfers where status = 'pending' and next_attempt <= now())
     and not exists (select 1 from public.payment_refunds where status = 'pending' and next_attempt <= now())
     and not exists (select 1 from public.online_payouts_to_refresh()) then
    return;
  end if;
  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'order_live_worker_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'order_live_worker_secret';
  if endpoint is null or secret is null then return; end if;
  perform net.http_post(
    url := regexp_replace(endpoint, '/functions/v1/order-live/?$', '/functions/v1/payments/process'),
    headers := jsonb_build_object('x-order-live-secret', secret, 'Content-Type', 'application/json'),
    body := '{}'::jsonb);
end $$;
