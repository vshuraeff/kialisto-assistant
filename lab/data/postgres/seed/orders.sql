-- on later starts refresh the three clocks together and keep edits to the other columns
INSERT INTO public.orders
SELECT g,
       ts,
       ts AT TIME ZONE 'UTC',
       extract(epoch FROM ts)::bigint,
       (ARRAY['north', 'south', 'east', 'west'])[1 + g % 4],
       (ARRAY['new', 'shipped', 'delivered', 'cancelled'])[1 + (g * 7) % 4],
       10 + (g * 37 % 49000) / 100.0,
       g % 3 <> 0,
       CASE WHEN g % 5 = 0 THEN NULL ELSE 'synthetic order ' || g END
FROM (SELECT g, now() - (2000 - g) * interval '43 seconds' AS ts FROM generate_series(1, 2000) AS g) AS s
ON CONFLICT (id) DO UPDATE SET
  created_at = EXCLUDED.created_at,
  local_time = EXCLUDED.local_time,
  created_epoch = EXCLUDED.created_epoch;
