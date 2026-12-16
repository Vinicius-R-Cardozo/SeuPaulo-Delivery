-- Restaura o checkout usado pelo app para bancos inicializados pelo repositório.
-- Bancos que já têm o RPC mantêm a função e suas permissões.
alter table public.orders add column if not exists idempotency_key uuid;
alter table public.coupons
  add column if not exists first_order_only boolean not null default false,
  add column if not exists per_user_limit integer not null default 1;

-- Preserva as regras de cupom em bancos novos.
do $coupon_baseline$
begin
  if to_regprocedure('public.coupon_discount(public.coupons,numeric)') is null then
    execute $definition$
CREATE OR REPLACE FUNCTION public.coupon_discount(p_coupon public.coupons, p_subtotal numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_used int;
begin
  if not p_coupon.active then raise exception 'Cupom inativo.'; end if;
  if p_coupon.expires_at < now() then raise exception 'Cupom expirado.'; end if;
  if p_coupon.used_count >= p_coupon.max_uses then raise exception 'Cupom esgotado.'; end if;
  if p_subtotal < p_coupon.min_subtotal then
    raise exception 'Pedido mínimo de R$ % para este cupom.', replace(to_char(p_coupon.min_subtotal, 'FM999990.00'), '.', ',');
  end if;
  select count(*) into v_used from public.coupon_usage
   where coupon_code = p_coupon.code and user_id = auth.uid();
  if v_used >= p_coupon.per_user_limit then raise exception 'Você já usou este cupom.'; end if;
  if p_coupon.first_order_only and exists (
    select 1 from public.orders where customer_id = auth.uid() and status <> 'cancelled'
  ) then
    raise exception 'Este cupom vale só no primeiro pedido.';
  end if;
  if p_coupon.type = 'percent' then
    return least(p_subtotal, round(p_subtotal * p_coupon.value / 100, 2));
  end if;
  return least(p_subtotal, p_coupon.value);
end; $function$
    $definition$;
    revoke all on function public.coupon_discount(public.coupons,numeric) from public, anon, authenticated;
  end if;
  if to_regprocedure('public.validate_coupon(text,numeric)') is null then
    execute $definition$
CREATE OR REPLACE FUNCTION public.validate_coupon(p_code text, p_subtotal numeric)
 RETURNS public.coupons
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c public.coupons;
begin
  select * into c from public.coupons where upper(code) = upper(trim(p_code));
  if not found then raise exception 'Cupom não encontrado.'; end if;
  perform public.coupon_discount(c, p_subtotal);
  return c;
end; $function$
    $definition$;
    revoke all on function public.validate_coupon(text,numeric) from public, anon, authenticated;
    grant execute on function public.validate_coupon(text,numeric) to authenticated;
  end if;
end;
$coupon_baseline$;

do $baseline$
begin
  if to_regprocedure('public.place_order(jsonb,text,uuid,text,text,numeric,uuid,numeric)') is null then
    create unique index if not exists orders_customer_idempotency_key_idx
      on public.orders (customer_id, idempotency_key)
      where idempotency_key is not null;

    execute $definition$
CREATE OR REPLACE FUNCTION public.place_order(p_items jsonb, p_fulfillment text, p_address_id uuid, p_payment_method text, p_coupon_code text DEFAULT NULL::text, p_change_for numeric DEFAULT NULL::numeric, p_idempotency_key uuid DEFAULT NULL::uuid, p_expected_total numeric DEFAULT NULL::numeric)
 RETURNS orders
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
declare
  -- Mesmos parâmetros de src/data/restaurant.ts
  c_lat constant double precision := -19.9599330;
  c_lng constant double precision := -44.1999790;
  c_base_fee constant numeric := 4.99;
  c_per_km constant numeric := 1.6;
  c_min_order constant numeric := 20;
  c_prep_min constant int := 25;

  v_uid uuid := auth.uid();
  v_prof public.profiles;
  v_existing public.orders;
  v_addr public.addresses;
  v_addr_json jsonb;
  v_item jsonb; v_sel jsonb; v_group jsonb; v_opt jsonb;
  v_prod public.products;
  v_qty int;
  v_unit numeric;
  v_addons jsonb;
  v_items jsonb := '[]'::jsonb;
  v_subtotal numeric := 0;
  v_fee numeric := 0;
  v_km double precision;
  v_eta int := c_prep_min;
  v_coupon public.coupons;
  v_discount numeric := 0;
  v_total numeric;
  v_code text;
  v_order public.orders;
  v_count int;
begin
  if v_uid is null then raise exception 'Faça login para pedir.'; end if;
  select * into v_prof from public.profiles where id = v_uid;
  if not coalesce(v_prof.role='customer' or (v_prof.role='driver' and v_prof.customer_enabled),false) then raise exception 'Somente clientes podem fazer pedidos.'; end if;

  -- Repetição da mesma requisição (toque duplo / retry): devolve o mesmo pedido.
  if p_idempotency_key is not null then
    perform pg_advisory_xact_lock(hashtext(v_uid::text || p_idempotency_key::text));
    select * into v_existing from public.orders
     where customer_id = v_uid and idempotency_key = p_idempotency_key;
    if found then return v_existing; end if;
  end if;

  if p_fulfillment not in ('delivery', 'pickup') then raise exception 'Forma de entrega inválida.'; end if;
  if p_payment_method not in ('pix', 'card') then raise exception 'Escolha Pix ou cartão: o pagamento é feito pelo app.'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Seu carrinho está vazio.';
  end if;
  if jsonb_array_length(p_items) > 50 then raise exception 'Pedido com itens demais.'; end if;

  -- Itens: preço e adicionais sempre do cardápio atual.
  for v_item in select * from jsonb_array_elements(p_items) loop
    select * into v_prod from public.products where id = v_item->>'productId';
    if not found then raise exception 'Produto não encontrado no cardápio.'; end if;
    if not v_prod.available then raise exception '% está indisponível no momento.', v_prod.name; end if;
    v_qty := coalesce((v_item->>'quantity')::int, 0);
    if v_qty < 1 or v_qty > 99 then raise exception 'Quantidade inválida para %.', v_prod.name; end if;

    v_unit := v_prod.price;
    v_addons := '[]'::jsonb;
    for v_sel in select * from jsonb_array_elements(coalesce(v_item->'addons', '[]'::jsonb)) loop
      select g into v_group from jsonb_array_elements(v_prod.addon_groups) g
       where g->>'id' = v_sel->>'groupId';
      select o into v_opt from jsonb_array_elements(coalesce(v_group->'options', '[]'::jsonb)) o
       where o->>'id' = v_sel->>'optionId';
      if v_group is null or v_opt is null then
        raise exception 'Adicional inválido em %.', v_prod.name;
      end if;
      v_unit := v_unit + (v_opt->>'price')::numeric;
      v_addons := v_addons || jsonb_build_object(
        'groupId', v_group->>'id', 'groupName', v_group->>'name',
        'optionId', v_opt->>'id', 'optionName', v_opt->>'name',
        'price', (v_opt->>'price')::numeric);
      v_group := null; v_opt := null;
    end loop;
    -- Respeita mínimo/máximo de cada grupo.
    for v_group in select * from jsonb_array_elements(v_prod.addon_groups) loop
      select count(*) into v_count from jsonb_array_elements(v_addons) a
       where a->>'groupId' = v_group->>'id';
      if coalesce((v_group->>'max')::int, 0) > 0 and v_count > (v_group->>'max')::int then
        raise exception 'Muitas opções em "%" (%).', v_group->>'name', v_prod.name;
      end if;
      if coalesce((v_group->>'required')::boolean, false)
         and v_count < greatest(coalesce((v_group->>'min')::int, 1), 1) then
        raise exception 'Escolha uma opção em "%" (%).', v_group->>'name', v_prod.name;
      end if;
    end loop;

    v_subtotal := v_subtotal + v_unit * v_qty;
    v_items := v_items || jsonb_build_object(
      'id', coalesce(nullif(v_item->>'id', ''), gen_random_uuid()::text),
      'product', jsonb_build_object(
        'id', v_prod.id, 'categorySlug', v_prod.category_slug, 'name', v_prod.name,
        'description', coalesce(v_prod.description, ''), 'price', v_prod.price,
        'image', coalesce(v_prod.image, ''), 'available', v_prod.available,
        'serves', v_prod.serves, 'tags', coalesce(to_jsonb(v_prod.tags), '[]'::jsonb),
        'popular', v_prod.popular, 'isNew', v_prod.is_new, 'addonGroups', v_prod.addon_groups),
      'quantity', v_qty,
      'addons', v_addons,
      'notes', nullif(left(coalesce(v_item->>'notes', ''), 300), ''),
      'unitPrice', v_unit);
  end loop;

  if v_subtotal < c_min_order then
    raise exception 'Pedido mínimo de R$ %.', replace(to_char(c_min_order, 'FM999990.00'), '.', ',');
  end if;

  -- Endereço (snapshot) e taxa de entrega pela distância até o bar.
  if p_fulfillment = 'delivery' then
    select * into v_addr from public.addresses where id = p_address_id and user_id = v_uid;
    if not found then raise exception 'Escolha um endereço de entrega.'; end if;
    v_km := 6371 * 2 * asin(sqrt(
      power(sin(radians(v_addr.lat - c_lat) / 2), 2)
      + power(sin(radians(v_addr.lng - c_lng) / 2), 2) * cos(radians(c_lat)) * cos(radians(v_addr.lat))));
    v_fee := round((c_base_fee + v_km * c_per_km)::numeric, 2);
    v_eta := greatest(5, round(c_prep_min + v_km / 22 * 60)::int);
    v_addr_json := jsonb_build_object(
      'id', v_addr.id, 'userId', v_addr.user_id, 'label', v_addr.label,
      'street', v_addr.street, 'number', v_addr.number, 'complement', v_addr.complement,
      'reference', v_addr.reference, 'neighborhood', v_addr.neighborhood, 'city', v_addr.city,
      'state', v_addr.state, 'zip', v_addr.zip, 'lat', v_addr.lat, 'lng', v_addr.lng,
      'isDefault', v_addr.is_default, 'createdAt', v_addr.created_at);
  end if;

  -- Cupom: travado para contar o uso sem corrida.
  if nullif(trim(coalesce(p_coupon_code, '')), '') is not null then
    select * into v_coupon from public.coupons where upper(code) = upper(trim(p_coupon_code)) for update;
    if not found then raise exception 'Cupom não encontrado.'; end if;
    v_discount := public.coupon_discount(v_coupon, v_subtotal);
  end if;

  v_total := v_subtotal - v_discount + v_fee;
  if p_expected_total is not null and abs(v_total - p_expected_total) > 0.02 then
    raise exception 'Os preços mudaram desde que você montou o carrinho. Revise o carrinho: o total agora é R$ %.',
      replace(to_char(v_total, 'FM999990.00'), '.', ',');
  end if;
  if p_payment_method = 'cash' and p_change_for is not null and p_change_for < v_total then
    raise exception 'O troco precisa ser maior que o total.';
  end if;

  loop
    v_code := '#' || (
      select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', (get_byte(b, i) % 32) + 1, 1), '')
      from (select gen_random_bytes(6) b) x, generate_series(0, 5) i);
    exit when not exists (select 1 from public.orders where code = v_code);
  end loop;

  insert into public.orders (
    code, customer_id, customer_name, customer_phone, items, fulfillment, address,
    subtotal, delivery_fee, discount, total, coupon_code, payment_method, payment_status,
    change_for, status, status_history, eta_minutes, idempotency_key)
  values (
    v_code, v_uid, v_prof.full_name, v_prof.phone, v_items, p_fulfillment, v_addr_json,
    v_subtotal, v_fee, v_discount, v_total, v_coupon.code, p_payment_method, 'pending',
    case when p_payment_method = 'cash' then p_change_for end,
    'received', jsonb_build_array(jsonb_build_object('status', 'received', 'at', now())),
    v_eta, p_idempotency_key)
  returning * into v_order;

  if v_coupon.code is not null then
    update public.coupons set used_count = used_count + 1 where code = v_coupon.code;
    insert into public.coupon_usage (coupon_code, user_id, order_id)
    values (v_coupon.code, v_uid, v_order.id);
  end if;

  return v_order;
end; $function$
    $definition$;
    revoke all on function public.place_order(jsonb,text,uuid,text,text,numeric,uuid,numeric) from public, anon, authenticated;
    grant execute on function public.place_order(jsonb,text,uuid,text,text,numeric,uuid,numeric) to authenticated;
    drop policy if exists "Create initial order" on public.orders;
  end if;
end;
$baseline$;
