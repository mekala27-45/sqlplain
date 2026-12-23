import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSql } from "../src/analyze.ts";
import { parseSql } from "../src/parser.ts";
import { SAMPLE_SCHEMA } from "../src/schema.ts";

test("safe rewrites are applied and the result still parses", () => {
  const analysis = analyzeSql(
    "SELECT o.id FROM orders o WHERE o.customer_id = NULL "
    + "AND (o.status = 'paid' OR o.status = 'shipped') ORDER BY o.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.ok(analysis.rewrites.rewrittenSql);
  assert.ok(analysis.rewrites.rewrittenSql.includes("IS NULL"));
  assert.ok(analysis.rewrites.rewrittenSql.includes("IN ('paid', 'shipped')"));
  parseSql(analysis.rewrites.rewrittenSql);
});

test("advisory suggestions are never applied", () => {
  const analysis = analyzeSql("SELECT * FROM orders", SAMPLE_SCHEMA);
  const advisory = analysis.rewrites.suggestions.filter((s) => !s.safe);
  assert.ok(advisory.length > 0);
  assert.ok(advisory.every((s) => !s.applied));
  assert.equal(analysis.rewrites.rewrittenSql, null);
});

test("comma join becomes an explicit join in the rewrite", () => {
  const analysis = analyzeSql(
    "SELECT o.id, c.name FROM orders o, customers c WHERE o.customer_id = c.id "
    + "AND o.status = 'paid' ORDER BY o.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.ok(analysis.rewrites.rewrittenSql?.includes("INNER JOIN customers AS c ON o.customer_id = c.id"));
  assert.ok(analysis.rewrites.rewrittenSql?.includes("WHERE o.status = 'paid'"));
});

test("range pair becomes between", () => {
  const analysis = analyzeSql(
    "SELECT o.id FROM orders o WHERE o.total_cents >= 100 AND o.total_cents <= 500 "
    + "ORDER BY o.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.ok(analysis.rewrites.rewrittenSql?.includes("BETWEEN 100 AND 500"));
});

test("literal function folding keeps the compared value", () => {
  const analysis = analyzeSql(
    "SELECT c.id FROM customers c WHERE lower(c.email) = lower('A@EXAMPLE.COM') "
    + "ORDER BY c.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.ok(analysis.rewrites.rewrittenSql?.includes("'a@example.com'"));
});

test("double negation and true conjunct drop out", () => {
  const analysis = analyzeSql(
    "SELECT o.id FROM orders o WHERE NOT NOT o.status = 'paid' AND 1 = 1 "
    + "ORDER BY o.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  const rewritten = analysis.rewrites.rewrittenSql ?? "";
  assert.ok(!rewritten.includes("NOT NOT"));
  assert.ok(!rewritten.includes("1 = 1"));
});

test("clean query gets no suggestions and no rewrite", () => {
  const analysis = analyzeSql(
    "SELECT o.id FROM orders o WHERE o.status = 'paid' ORDER BY o.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.deepEqual(analysis.rewrites.suggestions, []);
  assert.equal(analysis.rewrites.rewrittenSql, null);
});
