-- Both slips share one immutable order snapshot and one dispatch authorization.
create or replace function kitchen_print.capture() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.status in ('delivered','cancelled') then
    update kitchen_print.jobs set state='cancelled',lease=null
      where order_id=new.id and state in ('pending','reserved');
  elsif old.status='received' and new.status='confirmed' and public.is_admin()
    and exists(select from kitchen_print.device where enabled) then
    insert into kitchen_print.jobs(order_id,ticket) values(new.id,jsonb_build_object(
      'code',new.code,'ordered_at',to_char(new.created_at at time zone 'America/Sao_Paulo','DD/MM HH24:MI'),
      'items',new.items,'bag',jsonb_build_object(
        'customer',new.customer_name,'address',jsonb_strip_nulls(jsonb_build_object(
          'street',new.address->>'street','number',new.address->>'number','complement',new.address->>'complement',
          'neighborhood',new.address->>'neighborhood','city',new.address->>'city','state',new.address->>'state',
          'reference',new.address->>'reference')),
        'subtotal',new.subtotal,'discount',new.discount,'delivery_fee',new.delivery_fee,'total',new.total,
        'payment_method',new.payment_method,'payment_status',new.payment_status,'change_for',new.change_for,
        'confirmed_at',to_char(now() at time zone 'America/Sao_Paulo','DD/MM HH24:MI'))))
      on conflict(order_id,copy_no) do nothing;
  end if;
  return new;
end $$;
