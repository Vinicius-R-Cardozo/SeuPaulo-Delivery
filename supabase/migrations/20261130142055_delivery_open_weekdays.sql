set local lock_timeout = '5s';

create table public.delivery_schedule (
  id smallint primary key default 1 check (id = 1),
  open_weekdays smallint[] not null check (
    (cardinality(open_weekdays) = 0 or (
      array_ndims(open_weekdays) = 1 and array_lower(open_weekdays, 1) = 1
      and array_position(open_weekdays, null::smallint) is null
    ))
    and cardinality(open_weekdays) <= 7
    and open_weekdays <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[]
  )
);

-- Unidade Angola: de terça a domingo. Domingo = 0, segunda = 1.
insert into public.delivery_schedule (open_weekdays) values (array[0, 2, 3, 4, 5, 6]::smallint[]);

alter table public.delivery_schedule enable row level security;

revoke all on public.delivery_schedule from public, anon, authenticated;
grant select on public.delivery_schedule to anon, authenticated;
grant update (open_weekdays) on public.delivery_schedule to authenticated;

create policy "Read delivery schedule"
  on public.delivery_schedule for select to anon, authenticated
  using (true);

create policy "Admins update delivery schedule"
  on public.delivery_schedule for update to authenticated
  using ((select public.is_admin()))
  with check ((select public.is_admin()));

create function menu_internal.guard_order_delivery_schedule()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.delivery_schedule
    where id = 1
      and extract(dow from statement_timestamp() at time zone 'America/Sao_Paulo')::smallint
        = any (open_weekdays)
  ) then
    raise exception 'O bar está fechado hoje. Volte em um dia de funcionamento.';
  end if;
  return new;
end;
$$;

revoke execute on function menu_internal.guard_order_delivery_schedule() from public, anon, authenticated;

create trigger guard_order_delivery_schedule
  before insert on public.orders
  for each row execute function menu_internal.guard_order_delivery_schedule();
