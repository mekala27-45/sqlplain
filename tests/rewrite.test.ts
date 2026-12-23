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
  assert.ok(analysis.rewrites.rewrittenSql.includes("o.customer_id = NULL"));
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

test("literal function folding depends on the database", () => {
  const analysis = analyzeSql(
    "SELECT c.id FROM customers c WHERE lower(c.email) = lower('A@EXAMPLE.COM') "
    + "ORDER BY c.id LIMIT 10",
    SAMPLE_SCHEMA,
  );
  assert.equal(analysis.rewrites.rewrittenSql, null);
  assert.ok(analysis.rewrites.suggestions.some(s => s.id === "fold-literal-function" && !s.applied));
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

test("NULL comparisons require an explicit choice even when both operands are NULL", () => {
  for (const predicate of ["price = NULL", "price <> NULL", "NULL = price", "NULL <> price", "NULL = NULL AND id = 1"]) {
    const { rewrites } = analyzeSql("SELECT id FROM t WHERE " + predicate);
    const fix = rewrites.suggestions.find(s => s.id === "null-comparison-fix");
    assert.ok(fix && !fix.applied && !fix.safe);
    assert.equal(rewrites.rewrittenSql, null);
  }
});

test("numeric cast types survive an independent OR rewrite", () => {
  const { rewrites } = analyzeSql("SELECT CAST('1.5' AS INTEGER) FROM t WHERE id = 1 OR id = 2");
  assert.ok(rewrites.suggestions.some(s => s.id === "fold-literal-cast" && !s.safe && !s.applied));
  assert.match(rewrites.rewrittenSql ?? "", /CAST\('1.5' AS INTEGER\)/i);
});

test("distinct projection cannot omit a grouping key by repeating another key", () => {
  const { rewrites } = analyzeSql("SELECT DISTINCT id, id FROM t GROUP BY id, price");
  assert.equal(rewrites.rewrittenSql, null);
});

test("two calls or two separate parameters cannot be assumed to have one value", () => {
  for (const predicate of ["random() = 1 OR random() = 2", "? >= 0 AND ? <= 10"]) {
    assert.equal(analyzeSql("SELECT id FROM t WHERE " + predicate).rewrites.rewrittenSql, null);
  }
});

test("range bounds cannot change positional parameter order", () => {
  const sql = "SELECT id FROM t WHERE price <= ? AND price >= ?";
  assert.equal(analyzeSql(sql).rewrites.rewrittenSql, null);
});

test("a scalar under double negation may be coerced to a boolean", () => {
  assert.equal(analyzeSql("SELECT NOT NOT price FROM t").rewrites.rewrittenSql, null);
});

test("a predicate referencing a later table stays in the WHERE clause", () => {
  const sql = "SELECT a.id FROM a, b, c WHERE b.id = c.id AND a.id = b.id";
  assert.equal(analyzeSql(sql).rewrites.rewrittenSql, null);
});

test("lossy rendering keeps otherwise valid changes advisory", () => {
  for (const expression of ['"group"', "?", "$1", ":value", "INTERVAL '1 day'", "9007199254740993", "2.0", "a || (b * 3)"]) {
    const { rewrites } = analyzeSql(`SELECT ${expression} FROM t WHERE a = 1 OR a = 2`);
    assert.equal(rewrites.rewrittenSql, null, expression);
    const hint = rewrites.suggestions.find((s) => s.id === "or-to-in");
    assert.equal(hint?.applied, false, expression);
    assert.equal(hint?.safe, false, expression);
  }
});

test("functions, mixed literal types and null comparisons are not combined", () => {
  for (const condition of [
    "random() >= 1 AND random() <= 3",
    "a = 1 OR a = '2'", "a = NULL OR a = 1", "a = 1 AND NULL = NULL", "a >= 1 AND a <= '3'",
    "a = 1 AND 'Text' = 'text'", "a = NULL", "NULL <> a",
  ]) {
    assert.equal(analyzeSql(`SELECT id FROM t WHERE ${condition}`).rewrites.rewrittenSql, null, condition);
  }
});

test("DISTINCT can drop when the projection includes all grouped columns", () => {
  const { rewrites } = analyzeSql("SELECT DISTINCT b, a FROM t GROUP BY a, b");
  assert.equal(rewrites.rewrittenSql, "SELECT b, a FROM t GROUP BY a, b");
});

test("a comma join must link the two local tables", () => {
  const { rewrites } = analyzeSql("SELECT t.id FROM t WHERE EXISTS (SELECT 1 FROM u, v WHERE t.id = v.id)");
  assert.equal(rewrites.rewrittenSql, null);
});

test("a filter edit cannot discard a comment, hint or schema qualifier", () => {
  for (const sql of [
    "/* heading */ SELECT id FROM t WHERE a = 1 OR a = 2",
    "SELECT /*+ custom */ id FROM t WHERE a = 1 OR a = 2",
    "SELECT id FROM t WHERE a = 1 OR a = 2 -- trailing",
    "SELECT main.t.id FROM t WHERE a = 1 OR a = 2",
    "SELECT id FROM t WHERE main.t.a = 1 OR main.t.a = 2",
  ]) {
    const { rewrittenSql, suggestions } = analyzeSql(sql).rewrites;
    assert.equal(rewrittenSql, null, sql);
    assert.ok(suggestions.some(s => s.id === "or-to-in" && !s.safe && !s.applied), sql);
  }
  const literal = "SELECT id FROM t WHERE name = '--' OR name = '/*';";
  assert.equal(analyzeSql(literal).rewrites.rewrittenSql, "SELECT id FROM t WHERE name IN ('--', '/*')");
});
