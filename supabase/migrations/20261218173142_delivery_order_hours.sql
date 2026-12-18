set local lock_timeout = '5s';

update public.delivery_schedule
set open_weekdays = array[0, 3, 4, 5, 6]::smallint[]
where id = 1;

-- Horário da unidade Angola em Betim, usado também pelo cardápio de bebidas.
create function menu_internal.bar_open_at(p_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
    from (values
      (0, time '12:00', time '18:00'),
      (2, time '11:30', time '15:00'),
      (3, time '11:30', time '23:00'),
      (4, time '11:30', time '23:00'),
      (5, time '11:30', time '24:00'),
      (6, time '12:00', time '24:00')
    ) as hours(weekday, opens, closes)
    cross join (select p_at at time zone 'America/Sao_Paulo' as local_time) as clock
    where hours.weekday = extract(dow from clock.local_time)
      and clock.local_time::time >= hours.opens and clock.local_time::time < hours.closes
  );
$$;

create or replace function menu_internal.beverages_open_at(p_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select menu_internal.bar_open_at(p_at) and exists (
    select 1
    from public.delivery_schedule as schedule
    where schedule.id = 1
      and extract(dow from p_at at time zone 'America/Sao_Paulo')::smallint
        = any (schedule.open_weekdays)
  );
$$;

create function menu_internal.delivery_status_at(p_at timestamptz)
returns table (status text, message text)
language sql stable set search_path = '' as $$
  select case
    when not bar_is_open then 'bar_closed'
    when not serves_today or after_cutoff then 'delivery_closed'
    else 'open'
  end, case
    when not bar_is_open then 'Bar fechado no momento. Confira o cardápio e volte durante o atendimento.'
    when not serves_today then 'Entregas fechadas hoje. Confira o cardápio e volte em um dia de atendimento.'
    when after_cutoff then 'Entregas fechadas por hoje. Aceitamos pedidos para entrega e retirada até as 14h30.'
    else null
  end
  from (
    select
      menu_internal.bar_open_at(p_at) as bar_is_open,
      exists (
        select 1
        from public.delivery_schedule as schedule
        where schedule.id = 1
          and extract(dow from local_time)::smallint = any (schedule.open_weekdays)
      ) as serves_today,
      local_time::time >= time '14:30' as after_cutoff
    from (select p_at at time zone 'America/Sao_Paulo' as local_time) as clock
  ) as availability;
$$;

create function public.get_delivery_status()
returns table (status text, message text)
language sql stable set search_path = '' as $$
  select * from menu_internal.delivery_status_at(statement_timestamp());
$$;

revoke all on function menu_internal.bar_open_at(timestamptz) from public;
revoke all on function menu_internal.delivery_status_at(timestamptz) from public;
revoke all on function public.get_delivery_status() from public;
grant execute on function menu_internal.bar_open_at(timestamptz) to anon, authenticated, service_role;
grant execute on function menu_internal.delivery_status_at(timestamptz) to anon, authenticated, service_role;
grant execute on function public.get_delivery_status() to anon, authenticated, service_role;

create or replace function menu_internal.guard_order_delivery_schedule()
returns trigger language plpgsql set search_path = '' as $$
declare
  availability record;
begin
  select * into availability from menu_internal.delivery_status_at(statement_timestamp());
  if availability.status <> 'open' then
    raise exception using message = availability.message;
  end if;
  return new;
end;
$$;
