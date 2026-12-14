-- synthetic data, relative to now() so that the last 24 hours are always filled

CREATE TABLE public.orders (
  id              bigint PRIMARY KEY,
  created_at      timestamptz NOT NULL,
  local_time      timestamp without time zone NOT NULL,
  created_epoch   bigint NOT NULL,
  region          text NOT NULL,
  status          text NOT NULL,
  amount          numeric(10, 2) NOT NULL,
  paid            boolean NOT NULL,
  note            text
);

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
FROM (SELECT g, now() - (2000 - g) * interval '43 seconds' AS ts FROM generate_series(1, 2000) AS g) AS s;

CREATE TABLE public."Order Items" (
  id            bigint PRIMARY KEY,
  order_id      bigint NOT NULL REFERENCES public.orders (id),
  created_at    timestamptz NOT NULL,
  "weird ""name""" text NOT NULL,
  "select"      integer NOT NULL
);

INSERT INTO public."Order Items"
SELECT g, 1 + g % 2000, now() - (3000 - g) * interval '28 seconds', 'item ' || (g % 50), g % 9
FROM generate_series(1, 3000) AS g;

CREATE TABLE public.settings (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  description text
);

INSERT INTO public.settings VALUES
  ('currency', 'EUR', 'synthetic setting'),
  ('page_size', '50', 'synthetic setting'),
  ('maintenance', 'off', NULL);

CREATE TABLE reporting.daily (
  day      date NOT NULL,
  region   text NOT NULL,
  orders   integer NOT NULL,
  revenue  numeric(12, 2) NOT NULL,
  PRIMARY KEY (day, region)
);

INSERT INTO reporting.daily
SELECT (now() - d * interval '1 day')::date,
       r,
       50 + (d * 13 + length(r) * 7) % 40,
       (50 + (d * 13 + length(r) * 7) % 40) * 31.5
FROM generate_series(0, 29) AS d, unnest(ARRAY['north', 'south', 'east', 'west']) AS r;

-- text that a query builder must treat as data; the second column name holds a macro prefix
CREATE TABLE public.hostile (
  id        integer PRIMARY KEY,
  payload   text NOT NULL,
  "x$__y"   integer NOT NULL DEFAULT 0
);

INSERT INTO public.hostile (id, payload) VALUES
  (1, 'single '' quote'),
  (2, 'back\slash'),
  (3, 'backslash before quote \'''),
  (4, '$__timeFilter(x)'),
  (5, '${region}'),
  (6, '[[region]]'),
  (7, '100% sure'),
  (8, 'under_score'),
  (9, E'line one\nline two'),
  (10, 'Grüße');

CREATE VIEW public.orders_by_region AS
SELECT region,
       count(*) AS orders,
       sum(amount) AS revenue,
       max(created_at) AS last_order_at
FROM public.orders
GROUP BY region;

GRANT USAGE ON SCHEMA public, reporting TO lab_reader, lab_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA public, reporting TO lab_reader, lab_writer;
GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, reporting TO lab_writer;
