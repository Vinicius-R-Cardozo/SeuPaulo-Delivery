-- O checkout legado insere pedidos sob o papel authenticated.
-- O gatilho calcula o repasse sem conceder acesso ao schema privado de pagamentos.
-- Retirada continua sem repasse e o valor de entrega mantém as faixas de R$ 5 e R$ 7.
CREATE OR REPLACE FUNCTION payments_internal.set_driver_payout() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  bar_lat constant double precision := -19.9599330;
  bar_lng constant double precision := -44.1999790;
  delivery_lat double precision := (NEW.address->>'lat')::double precision;
  delivery_lng double precision := (NEW.address->>'lng')::double precision;
  distance_km double precision;
BEGIN
  IF NEW.fulfillment <> 'delivery' OR delivery_lat IS NULL OR delivery_lng IS NULL THEN
    NEW.driver_payout := NULL;
  ELSE
    distance_km := 6371 * 2 * asin(sqrt(
      power(sin(radians(delivery_lat - bar_lat) / 2), 2)
      + power(sin(radians(delivery_lng - bar_lng) / 2), 2)
        * cos(radians(bar_lat)) * cos(radians(delivery_lat))));
    NEW.driver_payout := CASE WHEN distance_km <= 4 THEN 5.00 ELSE 7.00 END;
  END IF;
  RETURN NEW;
END
$$;
