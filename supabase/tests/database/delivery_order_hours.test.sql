begin;
select '1..1';

do $$
declare
  sample record;
  actual_status text;
begin
  for sample in select * from (values
    ('2026-12-14 13:00-03', 'bar_closed'),
    ('2026-12-15 13:00-03', 'delivery_closed'),
    ('2026-12-16 11:29:59-03', 'bar_closed'),
    ('2026-12-16 11:30-03', 'open'),
    ('2026-12-16 17:29:59.999999+00', 'open'),
    ('2026-12-16 17:30+00', 'delivery_closed'),
    ('2026-12-16 23:00-03', 'bar_closed'),
    ('2026-12-17 13:00-03', 'open'),
    ('2026-12-18 13:00-03', 'open'),
    ('2026-12-19 11:59:59-03', 'bar_closed'),
    ('2026-12-19 12:00-03', 'open'),
    ('2026-12-19 14:30-03', 'delivery_closed'),
    ('2026-12-20 11:59:59-03', 'bar_closed'),
    ('2026-12-20 12:00-03', 'open'),
    ('2026-12-20 14:30-03', 'delivery_closed'),
    ('2026-12-20 18:00-03', 'bar_closed')
  ) as cases(at_time, expected) loop
    select status into actual_status
    from menu_internal.delivery_status_at(sample.at_time::timestamptz);
    if actual_status is distinct from sample.expected then
      raise exception 'Horário %: esperado %, obtido %', sample.at_time, sample.expected, actual_status;
    end if;
  end loop;
end;
$$;

-- O fechamento manual do painel continua valendo para pedidos novos.
update public.delivery_schedule set open_weekdays = '{}' where id = 1;
create temporary table schedule_test (fulfillment text);
create trigger check_schedule before insert on schedule_test
for each row execute function menu_internal.guard_order_delivery_schedule();

do $$
declare
  kind text;
  expected_message text;
begin
  select message into expected_message from public.get_delivery_status();
  if expected_message is null then
    raise exception 'O fechamento administrativo não foi respeitado';
  end if;

  foreach kind in array array['pickup', 'delivery'] loop
    begin
      insert into schedule_test values (kind);
      raise exception 'O checkout aceitou o pedido fora do expediente';
    exception when raise_exception then
      if sqlerrm <> expected_message then raise; end if;
    end;
  end loop;
end;
$$;

set local role anon;
do $$
begin
  if not exists (select from public.get_delivery_status() where status <> 'open') then
    raise exception 'O aviso de fechamento deve estar disponível sem login';
  end if;
end;
$$;
reset role;

select 'ok 1 - expediente em Betim, corte às 14h30, fechamento no painel e bloqueio de entrega e retirada';
rollback;
