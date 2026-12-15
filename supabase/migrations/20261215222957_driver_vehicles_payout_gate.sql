-- A aprovação do motorista continua independente da análise dos veículos adicionais.
create table public.driver_vehicles (
  id uuid primary key default gen_random_uuid(),
  driver_id uuid not null references public.drivers(id) on delete cascade,
  vehicle_type text not null check (vehicle_type in ('moto','bicicleta','carro')),
  model text not null, color text not null, plate text not null,
  model_year integer, bike_kind text,
  original boolean not null default false,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  documents jsonb not null default '{}',
  reason text, reviewed_by uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz, created_at timestamptz not null default now(),
  check (original or vehicle_type in ('moto','bicicleta'))
);
create unique index driver_original_vehicle on public.driver_vehicles(driver_id) where original;
create index driver_vehicle_owner on public.driver_vehicles(driver_id, status);
create index pending_driver_vehicles on public.driver_vehicles(created_at) where status='pending';
create unique index driver_vehicle_plate on public.driver_vehicles
  (driver_id,upper(regexp_replace(plate,'[^a-zA-Z0-9]','','g')))
  where vehicle_type='moto' and status <> 'rejected';
alter table public.driver_vehicles enable row level security;
revoke all on public.driver_vehicles from public, anon, authenticated;
grant select on public.driver_vehicles to authenticated;
create policy "Veículos do próprio entregador e revisão administrativa" on public.driver_vehicles
  for select to authenticated using (driver_id=(select auth.uid()) or (select public.is_admin()));

-- A pasta é privada e imutável, inclusive durante a análise. Exclusão via rotina da conta.
create policy "Não substituir documentos de veículos" on storage.objects as restrictive
  for update to authenticated
  using (bucket_id <> 'driver-docs' or split_part(name,'/',2) <> 'vehicles')
  with check (bucket_id <> 'driver-docs' or split_part(name,'/',2) <> 'vehicles');
create policy "Não apagar documentos de veículos" on storage.objects as restrictive
  for delete to authenticated using (bucket_id <> 'driver-docs' or split_part(name,'/',2) <> 'vehicles');

alter table public.drivers add column selected_vehicle_id uuid;
insert into public.driver_vehicles(id,driver_id,vehicle_type,model,color,plate,original,status)
  select id,id,vehicle_type,model,color,plate,true,'approved' from public.drivers where status='approved';
update public.drivers d set selected_vehicle_id=case when d.status='approved' then d.id end,
  online=d.online and d.status='approved' and exists (
    select 1 from public.driver_payout_accounts a where a.driver_id=d.id and a.livemode and a.transfers_enabled
      and a.updated_at >= now()-interval '2 minutes');

create function public.submit_driver_vehicle(p_id uuid,p_type text,p_model text,p_color text,
  p_plate text,p_year integer,p_bike_kind text)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  docs jsonb := '{}';
  kind text;
  path text;
  kinds text[];
  plate_text text := upper(regexp_replace(coalesce(p_plate,''),'[ -]','','g'));
begin
  if actor is null or not public.is_active_driver() then raise exception 'Cadastro ainda não aprovado.'; end if;
  if p_id is null or coalesce(p_type,'') not in ('moto','bicicleta')
     or length(trim(coalesce(p_model,''))) not between 2 and 90
     or length(trim(coalesce(p_color,''))) not between 2 and 40 then
    raise exception 'Confira os dados do veículo.';
  end if;
  if p_type='moto' then
    if plate_text !~ '^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$' or
       coalesce(p_year,0) not between 1970 and extract(year from now())+1 then
      raise exception 'Confira o ano e a placa da moto.';
    end if;
    kinds := array['cnh_front','cnh_back','vehicle_doc'];
  else
    if coalesce(p_bike_kind,'') not in ('convencional','eletrica') then raise exception 'Informe o tipo de bicicleta.'; end if;
    kinds := array['bike_photo'];
    plate_text := 'N/A';
  end if;
  foreach kind in array kinds loop
    path := actor::text || '/vehicles/' || p_id::text || '/' || kind || '.jpg';
    if not exists (select from storage.objects o where o.bucket_id='driver-docs' and o.name=path
       and o.owner_id=actor::text and o.metadata->>'mimetype'='image/jpeg' and (o.metadata->>'size')::bigint>0)
    then raise exception 'Envie todos os documentos do veículo.'; end if;
    docs := docs || jsonb_build_object(kind,path);
  end loop;
  insert into public.driver_vehicles(id,driver_id,vehicle_type,model,color,plate,model_year,bike_kind,documents)
    values(p_id,actor,p_type,trim(p_model),trim(p_color),plate_text,
      case when p_type='moto' then p_year end,case when p_type='bicicleta' then p_bike_kind end,docs)
    on conflict(id) do nothing;
  if not exists(select from public.driver_vehicles where id=p_id and driver_id=actor and documents=docs)
    then raise exception 'Não foi possível enviar o veículo.'; end if;
  return p_id;
end $$;

create function public.review_driver_vehicle(p_id uuid,p_approve boolean,p_reason text default null)
returns void language plpgsql security definer set search_path='' as $$
declare v public.driver_vehicles;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Somente a administração pode analisar veículos.'; end if;
  if p_approve is null or (not p_approve and length(trim(coalesce(p_reason,''))) not between 3 and 400)
    then raise exception 'Informe o motivo da recusa.'; end if;
  update public.driver_vehicles set status=case when p_approve then 'approved' else 'rejected' end,
    reviewed_by=auth.uid(), reviewed_at=now(), reason=case when not p_approve then trim(p_reason) end
    where id=p_id and status='pending' and not original and driver_id<>auth.uid() returning * into v;
  if not found then raise exception 'Solicitação indisponível ou já analisada.'; end if;
end $$;
revoke all on function public.submit_driver_vehicle(uuid,text,text,text,text,integer,text),
  public.review_driver_vehicle(uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.submit_driver_vehicle(uuid,text,text,text,text,integer,text),
  public.review_driver_vehicle(uuid,boolean,text) to authenticated;
-- Manter os dados que o painel e os apps anteriores já leem em drivers.
create function public.guard_driver_availability() returns trigger
language plpgsql security definer set search_path='' as $$
declare v public.driver_vehicles;
begin
  if tg_op='INSERT' then
    if new.online then raise exception 'Comece offline.'; end if;
    new.selected_vehicle_id := case when new.status='approved' then gen_random_uuid() end;
    return new;
  end if;
  if new.id<>old.id then raise exception 'O entregador não pode ser substituído.'; end if;
  if new.status<>'approved' then new.online := false; end if;
  if old.selected_vehicle_id is null and old.status<>'approved' and new.status<>'approved'
    and auth.uid() is not null and not public.is_admin()
    and (new.vehicle_type,new.model,new.color,new.plate) is distinct from
        (old.vehicle_type,old.model,old.color,old.plate) then
    raise exception 'Atualize os dados pela análise de cadastro.';
  end if;
  if new.online and not old.online then
    if auth.uid() is distinct from new.id or not public.is_active_driver()
      then raise exception 'O cadastro precisa estar aprovado.'; end if;
    perform 1 from public.driver_payout_accounts a where a.driver_id=new.id
      and a.livemode and a.transfers_enabled and a.updated_at >= statement_timestamp()-interval '2 minutes'
      for share;
    if not found then raise exception 'Confirme sua conta de recebimento em Ganhos antes de ficar online.'; end if;
    if current_setting('app.driver_vehicle_choice',true) is distinct from new.selected_vehicle_id::text
       and (new.selected_vehicle_id is distinct from old.selected_vehicle_id or
         (select count(*) from public.driver_vehicles where driver_id=new.id and status='approved')>1)
      then raise exception 'Atualize o aplicativo para escolher o veículo antes de ficar online.'; end if;
    select * into v from public.driver_vehicles where id=new.selected_vehicle_id
      and driver_id=new.id and status='approved';
    if not found then raise exception 'Escolha um veículo aprovado do seu perfil.'; end if;
    if new.selected_vehicle_id is distinct from old.selected_vehicle_id and exists(
       select from public.orders where driver_id=new.id and status not in ('delivered','cancelled'))
      then raise exception 'Conclua a entrega atual antes de trocar de veículo.'; end if;
    new.vehicle_type:=v.vehicle_type; new.model:=v.model; new.color:=v.color; new.plate:=v.plate;
  elsif new.selected_vehicle_id is distinct from old.selected_vehicle_id
     or (old.selected_vehicle_id is not null and
         (new.vehicle_type,new.model,new.color,new.plate) is distinct from
         (old.vehicle_type,old.model,old.color,old.plate)) then
    raise exception 'Troque de veículo ao ficar online.';
  end if;
  if new.status='approved' and new.selected_vehicle_id is null then new.selected_vehicle_id := gen_random_uuid(); end if;
  return new;
end $$;

create function public.save_initial_driver_vehicle() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and old.selected_vehicle_id is not null then return new; end if;
  insert into public.driver_vehicles(id,driver_id,vehicle_type,model,color,plate,original,status)
    values(new.selected_vehicle_id,new.id,new.vehicle_type,new.model,new.color,new.plate,true,'approved');
  return new;
end $$;
create trigger vehicle_availability before insert or update on public.drivers
  for each row execute function public.guard_driver_availability();
create trigger driver_first_approval after insert or update of status on public.drivers
  for each row when (new.status='approved' and new.selected_vehicle_id is not null)
  execute function public.save_initial_driver_vehicle();

create function public.go_online_with_vehicle(p_vehicle_id uuid)
returns public.drivers language plpgsql security definer set search_path='' as $$
declare d public.drivers;
begin
  if p_vehicle_id is null or not public.is_active_driver() then raise exception 'Selecione um veículo aprovado.'; end if;
  perform 1 from public.driver_payout_accounts where driver_id=auth.uid() and livemode and transfers_enabled
    and updated_at>=statement_timestamp()-interval '2 minutes' for share;
  if not found then raise exception 'Confirme sua conta de recebimento em Ganhos antes de ficar online.'; end if;
  perform set_config('app.driver_vehicle_choice',p_vehicle_id::text,true);
  update public.drivers set selected_vehicle_id=p_vehicle_id,online=true
    where id=auth.uid() and status='approved' and not online returning * into d;
  if not found then raise exception 'Atualize o painel e confira se já está online.'; end if;
  return d;
end $$;

create or replace function public.can_accept_delivery() returns boolean
language sql stable security definer set search_path='' as $$
  select public.is_active_driver() and exists (
    select from public.drivers d join public.driver_vehicles v on v.driver_id=d.id and v.id=d.selected_vehicle_id
      join public.driver_payout_accounts a on a.driver_id=d.id and a.livemode
    where d.id=(select auth.uid()) and d.online and v.status='approved' and a.transfers_enabled
      and a.updated_at>=statement_timestamp()-interval '15 minutes')
$$;

create function public.driver_payout_disabled() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.livemode and (tg_op='DELETE' or not new.livemode or not new.transfers_enabled
      or new.driver_id<>old.driver_id or new.stripe_account_id<>old.stripe_account_id) then
    update public.drivers set online=false where id=old.driver_id and online;
  end if;
  return null;
end $$;
create trigger driver_disable_payout after update or delete on public.driver_payout_accounts
  for each row execute function public.driver_payout_disabled();

-- A tarefa de pagamentos revalida a Stripe sem depender de o aplicativo estar na tela.
create function public.online_payouts_to_refresh()
returns table(driver_id uuid, stripe_account_id text) language sql security definer set search_path='' as $$
  select a.driver_id,a.stripe_account_id from public.driver_payout_accounts a
    join public.drivers d on d.id=a.driver_id
    where d.online and a.livemode and a.transfers_enabled and a.updated_at < now()-interval '5 minutes'
    order by a.updated_at limit 10
$$;
revoke all on function public.online_payouts_to_refresh(),public.guard_driver_availability(),
  public.save_initial_driver_vehicle(),public.driver_payout_disabled(),public.go_online_with_vehicle(uuid)
  from public,anon,authenticated;
grant execute on function public.online_payouts_to_refresh() to service_role;
grant execute on function public.go_online_with_vehicle(uuid) to authenticated;

-- Se a Stripe ficar indisponível, encerrar a disponibilidade sem alterar os pedidos.
select cron.schedule('seu-paulo-driver-availability','* * * * *',$job$
  update public.drivers d set online=false where d.online and not exists (
    select from public.driver_payout_accounts a where a.driver_id=d.id and a.livemode and a.transfers_enabled
      and a.updated_at>=now()-interval '15 minutes');
$job$);
