SELECT *
FROM customers c, orders o
WHERE lower(c.email) = 'A@EXAMPLE.COM'
  AND o.customer_id = NULL
  AND c.name LIKE '%ann%'
