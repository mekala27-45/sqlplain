import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSql } from "../src/analyze.ts";
import { SAMPLE_SCHEMA } from "../src/schema.ts";

function riskIds(sql: string, withSchema = true): string[] {
  const analysis = analyzeSql(sql, withSchema ? SAMPLE_SCHEMA : null);
  return [...new Set(analysis.risks.map((r) => r.id))].sort();
}

test("clean bounded query scores 100 with no risks", () => {
  const analysis = analyzeSql(
    "SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id "
    + "WHERE o.status = 'paid' ORDER BY o.id LIMIT 50",
    SAMPLE_SCHEMA,
  );
  assert.deepEqual(analysis.risks, []);
  assert.equal(analysis.score, 100);
});

test("cartesian join is high severity", () => {
  const analysis = analyzeSql("SELECT o.id FROM orders o, customers c", SAMPLE_SCHEMA);
  const cartesian = analysis.risks.find((r) => r.id === "cartesian-join");
  assert.equal(cartesian?.severity, "high");
});

test("cross join is flagged even when explicit", () => {
  assert.ok(riskIds(
    "SELECT c.id, p.id FROM customers c CROSS JOIN products p ORDER BY c.id LIMIT 10",
  ).includes("cartesian-join"));
});

test("using clause satisfies the join predicate check", () => {
  const ids = riskIds(
    "SELECT o.id FROM orders o JOIN order_items i USING (id) ORDER BY o.id LIMIT 10",
  );
  assert.ok(!ids.includes("missing-join-predicate"));
});

test("left join anti join pattern is not flagged as filtered", () => {
  const ids = riskIds(
    "SELECT c.id FROM customers c LEFT JOIN orders o ON o.customer_id = c.id "
    + "WHERE o.id IS NULL ORDER BY c.id LIMIT 10",
  );
  assert.ok(!ids.includes("left-join-filtered"));
});

test("schema checks stay quiet without a schema", () => {
  const ids = riskIds("SELECT o.nope FROM orders o ORDER BY o.id LIMIT 5", false);
  assert.ok(!ids.includes("unknown-column"));
});

test("unknown table is flagged only with a schema", () => {
  assert.ok(riskIds("SELECT id FROM mystery ORDER BY id LIMIT 5").includes("unknown-table"));
  assert.ok(!riskIds("SELECT id FROM mystery ORDER BY id LIMIT 5", false).includes("unknown-table"));
});

test("offset without order is flagged", () => {
  assert.ok(riskIds("SELECT id FROM orders LIMIT 10 OFFSET 20").includes("offset-without-order"));
});

test("large limit is low severity", () => {
  const analysis = analyzeSql("SELECT id FROM orders ORDER BY id LIMIT 50000", SAMPLE_SCHEMA);
  assert.equal(analysis.risks.find((r) => r.id === "large-limit")?.severity, "low");
});

test("single aggregate row is not unbounded", () => {
  const ids = riskIds("SELECT count(*) AS n FROM orders");
  assert.ok(!ids.includes("unbounded-result"));
});

test("risks sort high severity first", () => {
  const analysis = analyzeSql("SELECT * FROM orders o, customers c", SAMPLE_SCHEMA);
  assert.equal(analysis.risks[0].severity, "high");
});

test("every risk carries evidence, message, and fix", () => {
  const analysis = analyzeSql(
    "SELECT * FROM customers c, orders o WHERE o.customer_id = NULL",
    SAMPLE_SCHEMA,
  );
  assert.ok(analysis.risks.length >= 3);
  for (const risk of analysis.risks) {
    assert.ok(risk.evidence.length > 0, risk.id);
    assert.ok(risk.message.length > 20, risk.id);
    assert.ok(risk.fix.length > 10, risk.id);
  }
});

test("ORDER BY checks sort expressions against the current query's tables", () => {
  for (const key of ["o.missing", "lower(o.missing)", "missing", "unknown_alias.id"]) {
    const sql = `SELECT o.id FROM orders o ORDER BY ${key} DESC LIMIT 10`;
    const result = analyzeSql(sql, SAMPLE_SCHEMA);
    const risk = result.risks.find(r => r.id === "unknown-column");
    assert.equal(risk?.clause, "ORDER BY", key);
    assert.equal(risk?.severity, "high", key);
  }
  assert.deepEqual(riskIds("SELECT o.id FROM orders o ORDER BY o.future_column LIMIT 10", false), []);
  assert.ok(riskIds("SELECT o.id FROM orders o ORDER BY x.id LIMIT 10", false).includes("unknown-column"));
});

test("ORDER BY resolves explicit aliases before input columns", () => {
  const from = " FROM orders o JOIN customers c ON o.customer_id = c.id ";
  for (const [selection, key] of [["o.id AS sale", "SALE"], ["o.id AS id", "id"], ["o.id", "1"],
    ["c.name", "o.placed_at"], ["c.name AS label", "lower(label)"]]) {
    assert.deepEqual(riskIds("SELECT " + selection + from + "ORDER BY " + key + " LIMIT 10"), []);
  }
  for (const selection of ["c.name", "o.id"]) {
    assert.ok(riskIds("SELECT " + selection + from + "ORDER BY id LIMIT 10").includes("ambiguous-column"));
  }
  assert.ok(riskIds("SELECT o.id AS sortkey" + from + "ORDER BY c.sortkey LIMIT 10").includes("unknown-column"));
});

test("a combined sort uses the set output and a nested query has its own ORDER BY scope", () => {
  const combined = "SELECT id AS item FROM orders UNION ALL SELECT id FROM customers ORDER BY ";
  assert.deepEqual(riskIds(combined + "item LIMIT 10"), []);
  assert.deepEqual(riskIds(combined + "1 LIMIT 10"), []);
  assert.ok(riskIds(combined + "status LIMIT 10").includes("unknown-column"));
  assert.deepEqual(riskIds(combined + "id LIMIT 10"), []);
  assert.ok(!riskIds("SELECT * FROM orders UNION ALL SELECT * FROM orders ORDER BY status LIMIT 10")
    .includes("unknown-column"));
  const nested = "SELECT s.id FROM (SELECT id FROM orders ORDER BY missing LIMIT 1) s ORDER BY s.id LIMIT 1";
  const risk = analyzeSql(nested, SAMPLE_SCHEMA).risks.find(r => r.id === "unknown-column");
  assert.equal(risk?.clause, "ORDER BY");
  assert.match(risk?.scope ?? "", /Subquery s/);
});
