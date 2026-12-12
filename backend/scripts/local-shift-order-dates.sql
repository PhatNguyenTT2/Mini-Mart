-- Local-only script: shift sale_order.order_date forward by a multiple of 7 days
-- so the latest benchmark order falls inside the current week while preserving day-of-week patterns.
-- Only benchmark orders (benchmark_run_id IS NOT NULL) are shifted and used as the anchor;
-- orders created by hand during demos keep their real dates.
-- Refuses to run on any database other than local non-SSL order_db.

BEGIN;

DO $$
DECLARE
  v_is_ssl boolean := false;
  v_max_date timestamptz;
  v_weeks int;
  v_shift_days int;
BEGIN
  IF current_database() <> 'order_db' THEN
    RAISE EXCEPTION 'Refusing to run order date shift on database "%". Expected "order_db".', current_database();
  END IF;

  SELECT COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)
  INTO v_is_ssl;
  IF v_is_ssl THEN
    RAISE EXCEPTION 'Refusing to run local order date shift over an SSL connection.';
  END IF;

  CREATE TABLE IF NOT EXISTS public.local_data_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  SELECT MAX(order_date) INTO v_max_date FROM public.sale_order WHERE benchmark_run_id IS NOT NULL;
  IF v_max_date IS NULL THEN
    RAISE NOTICE 'No benchmark rows in public.sale_order; skipping order date shift.';
    RETURN;
  END IF;

  v_weeks := FLOOR(EXTRACT(EPOCH FROM (NOW() - v_max_date)) / (7 * 86400))::int;
  v_shift_days := v_weeks * 7;

  IF v_shift_days <= 0 THEN
    RAISE NOTICE 'Latest order (%) is already within the current week; no shift needed.', v_max_date;
    RETURN;
  END IF;

  UPDATE public.sale_order
  SET order_date = order_date + make_interval(days => v_shift_days)
  WHERE benchmark_run_id IS NOT NULL;

  INSERT INTO public.local_data_meta (key, value, updated_at)
  VALUES ('order_date_original_max', v_max_date::text, NOW())
  ON CONFLICT (key) DO NOTHING;

  INSERT INTO public.local_data_meta (key, value, updated_at)
  VALUES ('order_date_shift_days', v_shift_days::text, NOW())
  ON CONFLICT (key) DO UPDATE
  SET value = (COALESCE(NULLIF(public.local_data_meta.value, ''), '0')::int + EXCLUDED.value::int)::text,
      updated_at = NOW();

  INSERT INTO public.local_data_meta (key, value, updated_at)
  VALUES ('order_date_shifted_at', NOW()::text, NOW())
  ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value,
      updated_at = NOW();

  RAISE NOTICE 'Shifted sale_order.order_date by % days (% weeks).', v_shift_days, v_weeks;
END $$;

COMMIT;

SELECT
  MIN(order_date) AS min_order_date,
  MAX(order_date) AS max_order_date,
  ROUND(EXTRACT(EPOCH FROM (NOW() - MAX(order_date))) / 86400.0, 2) AS days_since_max,
  COUNT(*)::int AS total_orders
FROM public.sale_order
WHERE benchmark_run_id IS NOT NULL;

SELECT
  EXTRACT(DOW FROM order_date)::int AS dow,
  COUNT(*)::int AS order_count
FROM public.sale_order
WHERE benchmark_run_id IS NOT NULL
GROUP BY 1
ORDER BY 1;
