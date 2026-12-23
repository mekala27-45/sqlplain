import assert from "node:assert/strict";
import { test } from "node:test";
import { renderQuery } from "../src/ast.ts";
import { parseSql } from "../src/parser.ts";
import { SqlRefusal } from "../src/tokenizer.ts";

test("NATURAL is not a bare table alias before a join", () => {
  for (const join of ["NATURAL JOIN", "natural left join", "NATURAL INNER JOIN"]) {
    assert.throws(
      () => parseSql(`SELECT t.id FROM t ${join} u WHERE a = 1 OR a = 2`),
      (err: unknown) => err instanceof SqlRefusal && err.kind === "unsupported" && /NATURAL/.test(err.message),
    );
  }
  assert.equal(parseSql('SELECT id FROM t AS "natural"').core.from?.base.alias, "natural");
});

test("joins, where, group, having, order, limit parse together", () => {
  const q = parseSql(
    "SELECT c.segment, count(*) AS n FROM customers c LEFT JOIN orders o "
    + "ON o.customer_id = c.id WHERE c.segment IS NOT NULL "
    + "GROUP BY c.segment HAVING count(*) > 2 ORDER BY n DESC LIMIT 10 OFFSET 5",
  );
  assert.equal(q.core.from?.joins[0].type, "left");
  assert.equal(q.core.groupBy.length, 1);
  assert.ok(q.core.having);
  assert.equal(q.limit, 10);
  assert.equal(q.offset, 5);
});

test("cte, subquery, and window function parse", () => {
  const q = parseSql(
    "WITH paid AS (SELECT customer_id, sum(total_cents) AS revenue FROM orders GROUP BY customer_id) "
    + "SELECT c.name, rank() OVER (PARTITION BY c.segment ORDER BY p.revenue DESC) AS r "
    + "FROM customers c JOIN paid p ON p.customer_id = c.id",
  );
  assert.equal(q.ctes.length, 1);
  assert.equal(q.ctes[0].name, "paid");
  assert.equal(q.core.items[1].expr.kind, "window");
});

test("in, between, case, cast, exists parse as expressions", () => {
  const q = parseSql(
    "SELECT CASE WHEN o.total_cents BETWEEN 1 AND 9 THEN 'small' ELSE 'large' END AS size, "
    + "CAST(o.id AS text) AS id_text FROM orders o "
    + "WHERE o.status IN ('paid', 'shipped') "
    + "AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id)",
  );
  assert.equal(q.core.items[0].expr.kind, "case");
  assert.equal(q.core.items[1].expr.kind, "cast");
});

test("set operation keeps trailing order and limit on the whole result", () => {
  const q = parseSql("SELECT id FROM customers UNION ALL SELECT id FROM orders ORDER BY id LIMIT 3");
  assert.equal(q.setOp?.op, "union");
  assert.equal(q.setOp?.all, true);
  assert.equal(q.limit, 3);
  assert.equal(q.orderBy.length, 1);
});

test("canonical rendering round trips through the parser", () => {
  const sql = "SELECT o.id, c.name FROM orders AS o INNER JOIN customers AS c "
    + "ON c.id = o.customer_id WHERE o.status = 'paid' ORDER BY o.id LIMIT 50";
  const once = renderQuery(parseSql(sql));
  const twice = renderQuery(parseSql(once));
  assert.equal(once, twice);
});

test("write statements are refused as unsupported", () => {
  for (const sql of [
    "INSERT INTO orders (id) VALUES (1)",
    "UPDATE orders SET status = 'paid'",
    "DELETE FROM orders WHERE id = 1",
    "DROP TABLE orders",
  ]) {
    assert.throws(
      () => parseSql(sql),
      (error: unknown) => error instanceof SqlRefusal && error.kind === "unsupported",
      sql,
    );
  }
});

test("a second statement is refused even after a valid select", () => {
  assert.throws(
    () => parseSql("SELECT id FROM orders; DELETE FROM orders"),
    (error: unknown) => error instanceof SqlRefusal && error.kind === "unsupported",
  );
});

test("malformed select is refused as invalid with a position", () => {
  assert.throws(
    () => parseSql("SELECT FROM orders"),
    (error: unknown) => error instanceof SqlRefusal && error.kind === "invalid"
      && error.span !== null,
  );
});

test("subquery in from needs an alias", () => {
  assert.throws(() => parseSql("SELECT x.id FROM (SELECT id FROM orders)"), SqlRefusal);
});

test("fetch first works as a limit synonym", () => {
  const q = parseSql("SELECT id FROM orders ORDER BY id FETCH FIRST 10 ROWS ONLY");
  assert.equal(q.limit, 10);
});

test("window frame parses and renders", () => {
  const q = parseSql(
    "SELECT sum(total_cents) OVER (ORDER BY placed_at ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS rolling FROM orders",
  );
  const rendered = renderQuery(q);
  assert.ok(rendered.includes("ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"));
});

test("named window definition parses", () => {
  const q = parseSql(
    "SELECT rank() OVER w AS r FROM orders WINDOW w AS (PARTITION BY status ORDER BY total_cents DESC)",
  );
  assert.equal(q.core.windows.length, 1);
  assert.equal(q.core.windows[0].name, "w");
});
