-- Horários do Seu Paulo 1 (Angola), conforme my-app/src/app/lib/bar.ts no site.
-- O calendário do painel pode fechar o delivery mesmo durante o expediente da casa.
create function menu_internal.beverages_open_at(p_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.delivery_schedule as s
    cross join (select p_at at time zone 'America/Sao_Paulo' as local_time) as clock
    join (values
      (0, time '12:00', time '18:00'),
      (2, time '11:30', time '15:00'),
      (3, time '11:30', time '23:00'),
      (4, time '11:30', time '23:00'),
      (5, time '11:30', time '24:00'),
      (6, time '12:00', time '24:00')
    ) as hours(weekday, opens, closes) on hours.weekday = extract(dow from clock.local_time)
    where s.id = 1 and hours.weekday = any(s.open_weekdays)
      and clock.local_time::time >= hours.opens and clock.local_time::time < hours.closes
  );
$$;
revoke all on function menu_internal.beverages_open_at(timestamptz) from public;
grant execute on function menu_internal.beverages_open_at(timestamptz) to anon, authenticated, service_role;

alter policy "products: leitura pública" on public.products using (
  available and menu_internal.served_on(available_weekdays, statement_timestamp())
  and (category_slug <> 'bebidas' or (select menu_internal.beverages_open_at(statement_timestamp())))
);

-- O checkout também valida o ID do catálogo, inclusive para carrinhos antigos e
-- para o place_order que lê o catálogo com privilégios de servidor.
create or replace function menu_internal.guard_order_products()
returns trigger language plpgsql set search_path = '' as $$
declare
  unavailable_name text;
begin
  if jsonb_typeof(new.items) is distinct from 'array' then
    raise exception 'Revise os itens do carrinho.';
  end if;

  select coalesce(p.name, nullif(item #>> '{product,name}', ''), 'Um item do carrinho')
    into unavailable_name
    from jsonb_array_elements(new.items) as cart(item)
    left join public.products as p on p.id = item #>> '{product,id}'
   where p.id is null or not p.available or p.archived_at is not null
      or not menu_internal.served_on(p.available_weekdays, statement_timestamp())
      or (p.category_slug = 'bebidas' and not (select menu_internal.beverages_open_at(statement_timestamp())))
   limit 1;

  if found then
    raise exception '% está indisponível. Remova o item do carrinho para continuar.', unavailable_name;
  end if;
  return new;
end;
$$;
