WITH paid AS (
  SELECT customer_id, sum(total_cents) AS revenue
  FROM orders
  WHERE status = 'paid'
  GROUP BY customer_id
)
SELECT c.segment, c.name, p.revenue,
       rank() OVER (PARTITION BY c.segment ORDER BY p.revenue DESC) AS revenue_rank
FROM customers c
JOIN paid p ON p.customer_id = c.id
ORDER BY p.revenue DESC
LIMIT 20
