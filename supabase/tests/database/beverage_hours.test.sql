begin;
select '1..1';
-- Executar em banco de teste com o catálogo do delivery.
update public.delivery_schedule set open_weekdays = array[0,1,2,3,4,5,6]::smallint[] where id = 1;
do $$
declare
  sample record;
begin
  for sample in select * from (values
    ('2026-12-07 12:00-03',false), ('2026-12-08 11:29:59-03',false),
    ('2026-12-08 11:30-03',true), ('2026-12-08 14:59:59-03',true), ('2026-12-08 15:00-03',false),
    ('2026-12-09 22:59:59-03',true), ('2026-12-09 23:00-03',false),
    ('2026-12-10 11:30-03',true), ('2026-12-10 23:00-03',false),
    ('2026-12-11 23:59:59-03',true), ('2026-12-12 00:00-03',false),
    ('2026-12-12 11:59:59-03',false), ('2026-12-12 12:00-03',true),
    ('2026-12-13 02:59:59+00',true), ('2026-12-13 00:00-03',false),
    ('2026-12-13 12:00-03',true), ('2026-12-13 18:00-03',false)
  ) as cases(at_time,expected) loop
    if menu_internal.beverages_open_at(sample.at_time::timestamptz) is distinct from sample.expected then
      raise exception 'Disponibilidade incorreta em %', sample.at_time;
    end if;
  end loop;
end;
$$;

update public.delivery_schedule set open_weekdays = '{}' where id = 1;
create temporary table cart_test (items jsonb);
create trigger check_items before insert on cart_test for each row execute function menu_internal.guard_order_products();
do $$
begin
  if menu_internal.beverages_open_at('2026-12-08 12:00-03') then
    raise exception 'Dia fechado no painel precisa prevalecer';
  end if;
  begin
    insert into cart_test values ('[{"product":{"id":"menu-agua-sem-gas","categorySlug":"pratos"}}]');
    raise exception 'O checkout aceitou bebida com o bar fechado';
  exception when raise_exception then
    if sqlerrm not like '%está indisponível%' then raise; end if;
  end;
end;
$$;
set local role anon;
do $$
begin
  if exists (select from public.products where category_slug = 'bebidas') then
    raise exception 'Bebidas visíveis no cardápio com o bar fechado';
  end if;
end;
$$;
reset role;
select 'ok 1 - horários em Betim, fechamento administrativo, cardápio e checkout';
rollback;
