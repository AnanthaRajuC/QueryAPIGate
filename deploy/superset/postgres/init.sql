-- `shop`: 50,000 orders from 2026-01-01 to 2026-09-01, one every seven minutes, the same every time. `superset`: empty,
-- for Superset's own tables.
CREATE DATABASE superset;
CREATE DATABASE shop;

\connect shop
CREATE TABLE orders (
    id         bigserial PRIMARY KEY,
    ordered_at timestamptz NOT NULL,
    region     text NOT NULL,
    category   text NOT NULL,
    quantity   int NOT NULL,
    total      numeric(12, 2) NOT NULL
);

INSERT INTO orders (ordered_at, region, category, quantity, total)
SELECT timestamptz '2026-01-01 00:00:00+00' + i * interval '7 minutes',
       (ARRAY['North', 'North', 'North', 'South', 'South', 'East', 'East', 'West'])[1 + i % 8],
       (ARRAY['Books', 'Books', 'Toys', 'Food', 'Food', 'Food', 'Garden'])[1 + i % 7],
       1 + i % 5,
       round((5 + (i * 37) % 900 / 10.0 + i / 2500.0)::numeric, 2)
FROM generate_series(0, 49999) AS i;

CREATE INDEX orders_ordered_at ON orders (ordered_at);
ANALYZE orders;
