import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { analyzeSql } from "../src/analyze.ts";
import { parseSchema } from "../src/schema.ts";

const columns = { id: "bigint", email: "text" };
const plain = parseSchema({ tables: { customers: { columns } } });
const indexed = parseSchema({
  tables: {
    customers: {
      columns,
      expressionIndexes: [
        { column: "email", function: "lower" },
        { column: "id", cast: "TEXT" },
      ],
    },
    orders: { columns },
  },
});

test("only the declared expression removes its filter warning", () => {
  for (const [predicate, warning, matches] of [
    ["lower(c.email) = 'user42@example.test'", "function-on-column", true],
    ["upper(c.email) = 'USER42@EXAMPLE.TEST'", "function-on-column", false],
    ["CAST(c.id AS TEXT) = '42'", "cast-on-column", true],
    ["CAST(c.id AS INTEGER) = 42", "cast-on-column", false],
  ] as const) {
    const sql = `SELECT c.id FROM customers c WHERE ${predicate} ORDER BY c.id LIMIT 10`;
    const warns = (schema: typeof plain) => analyzeSql(sql, schema).risks.some(r => r.id === warning);
    assert.equal(warns(plain), true, predicate);
    assert.equal(warns(indexed), !matches, predicate);
  }
});

test("SQLite uses both declared indexes on fixed lookups", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE customers(id BIGINT PRIMARY KEY, email TEXT);
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 128)
    INSERT INTO customers SELECT i, 'User' || i || '@Example.test' FROM ids;
  `);
  const sql = "SELECT c.id FROM customers c WHERE lower(c.email) = 'user42@example.test'";
  const before = db.prepare(sql).all();
  assert.deepEqual(before.map(row => row.id), [42]);
  db.exec("CREATE INDEX customer_email_lower ON customers(lower(email))");
  assert.deepEqual(db.prepare(sql).all(), before);
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all();
  assert.ok(plan.some(row => /\bSEARCH\b.*\bcustomer_email_lower\b/i.test(String(row.detail))));
  assert.ok(!analyzeSql(sql, indexed).risks.some(r => r.id === "function-on-column"));

  db.exec("CREATE INDEX customer_id_text ON customers(CAST(id AS TEXT))");
  const lookup = "SELECT email FROM customers WHERE CAST(id AS TEXT) = '42'";
  const castPlan = db.prepare("EXPLAIN QUERY PLAN " + lookup).all();
  assert.ok(castPlan.some(row => /\bSEARCH\b.*\bcustomer_id_text\b/i.test(String(row.detail))));
  assert.ok(!warnings(lookup).includes("cast-on-column"));
});

function warnings(sql: string): string[] {
  return analyzeSql(sql, indexed).risks.map((r) => r.id);
}

test("lookups match by resolved column and per comparison, including reversed operands", () => {
  const base = "SELECT c.id FROM customers c WHERE ";
  const result = analyzeSql(base + "(? = LOWER(c.email) OR CAST(id AS TEXT) >= '2') AND lower(email) < 'z'", indexed);
  assert.ok(!result.risks.some((r) => r.id.endsWith("-on-column")));
  assert.ok(!result.rewrites.suggestions.some((s) => s.id === "range-instead-of-function"));

  const mixed = analyzeSql(base + "lower(c.email) = 'a' OR upper(c.email) = 'B' OR lower(c.email) LIKE '%x'", indexed);
  const calls = mixed.risks.filter((r) => r.id === "function-on-column");
  assert.deepEqual(calls.map((r) => r.evidence.toLowerCase()).sort(), ["lower(c.email)", "upper(c.email)"]);
  assert.ok(mixed.risks.some((r) => r.id === "leading-wildcard-like"));
  assert.ok(mixed.rewrites.suggestions.some((s) => s.id === "range-instead-of-function"));
});

test("a declared index cannot hide other risk classes or change the SQL", () => {
  const sql = "SELECT * FROM customers WHERE lower(email) = 'a' AND id = NULL";
  const before = analyzeSql(sql, plain);
  const after = analyzeSql(sql, indexed);
  assert.deepEqual(after.risks, before.risks.filter((r) => r.id !== "function-on-column"));
  assert.ok(after.risks.some((r) => r.id === "null-comparison"));
  assert.equal(after.rewrites.rewrittenSql, before.rewrites.rewrittenSql);
  assert.equal(after.canonicalSql, before.canonicalSql);
});

test("nested expressions and non-lookup predicates still need review", () => {
  for (const predicate of [
    "trim(lower(email)) = 'x'", "lower(trim(email)) = 'x'", "lower(email, id) = 'a'",
    "lower(DISTINCT email) = 'x'", "lower(id) = 'x'", "lower(email) = NULL",
    "NOT (lower(email) = 'x')", "lower(email) <> 'x'", "lower(email) = email",
    "lower(email) LIKE '%@example.test'", "lower(email) || 'x' = 'ax'",
  ]) {
    assert.ok(warnings("SELECT id FROM customers WHERE " + predicate).includes("function-on-column"), predicate);
  }
  for (const target of ["text", "VARCHAR", "TEXT(10)"]) {
    assert.ok(warnings(`SELECT id FROM customers WHERE CAST(id AS ${target}) = '4'`).includes("cast-on-column"), target);
  }
});

test("an index on one table never transfers to a different or uncertain source", () => {
  const joined = "SELECT c.id FROM customers c JOIN orders o ON c.id = o.id WHERE ";
  assert.ok(!warnings(joined + "lower(c.email) = 'x'").includes("function-on-column"));
  assert.ok(warnings(joined + "lower(email) = 'x'").includes("ambiguous-column"));
  for (const sql of [
    joined + "lower(email) = 'x'",
    joined + "lower(o.email) = 'x'",
    "SELECT 1 FROM customers c WHERE lower(customers.email) = 'x'",
    "SELECT 1 FROM customers c JOIN orders c ON c.id = c.id WHERE lower(c.email) = 'x'",
    "SELECT 1 FROM customers, unknown_source WHERE lower(email) = 'x'",
    "SELECT 1 FROM archive.customers WHERE lower(email) = 'x'",
    "SELECT 1 FROM customers WHERE lower(archive.customers.email) = 'x'",
    'SELECT 1 FROM customers WHERE lower("Email") = \'x\'',
    "SELECT 1 FROM (SELECT email FROM customers) c WHERE lower(c.email) = 'x'",
    "WITH customers AS (SELECT email FROM orders) SELECT 1 FROM customers WHERE lower(email) = 'x'",
    "SELECT 1 FROM customers c WHERE EXISTS (SELECT 1 FROM orders WHERE lower(c.email) = 'x')",
    "SELECT 1 FROM customers c JOIN orders o ON lower(c.email) = 'x' AND o.id = c.id",
  ]) assert.ok(warnings(sql).includes("function-on-column"), sql);
});

test("validate index entries without treating a shorthand column as metadata", () => {
  const parse = (expressionIndexes: unknown) => parseSchema({ tables: { customers: { columns, expressionIndexes } } });
  for (const invalid of [
    null, "lower(email)", {}, { column: "missing", function: "lower" },
    { column: "email", function: "sum" }, { column: "id", cast: "" },
    { column: "email", function: "lower", where: "id > 0" },
    { column: "email", function: "lower", cast: "TEXT" },
    { column: "email", function: "trim(lower(email))" }, { column: "id", cast: "TEXT) OR (" },
  ]) assert.throws(() => parse([invalid]), /customers\.expressionIndexes\[0\]/);
  assert.throws(() => parse("lower(email)"), /expressionIndexes must be an array/);
  assert.throws(() => parseSchema({ tables: { t: { id: "text", expressionIndexes: [] } } }), /columns object/);
  const shorthand = parseSchema({ tables: { t: { expressionIndexes: "text" } } });
  assert.ok(shorthand.tables.get("t")?.columns.has("expressionindexes"));
  const typed = parse([{ column: "ID", cast: "DECIMAL(12, 2)" }]);
  for (const scale of [2, 3]) {
    const sql = `SELECT id FROM customers WHERE CAST(id AS DECIMAL(12,${scale})) >= 42`;
    assert.equal(analyzeSql(sql, typed).risks.some((r) => r.id === "cast-on-column"), scale !== 2);
  }
});
