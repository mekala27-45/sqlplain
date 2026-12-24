import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSql } from "../src/analyze.ts";
import { renderQuery } from "../src/ast.ts";
import { parseSql } from "../src/parser.ts";
import { SAMPLE_SCHEMA } from "../src/schema.ts";
import { SqlRefusal } from "../src/tokenizer.ts";

function analyze(sql: string) {
  return analyzeSql(sql, SAMPLE_SCHEMA);
}

test("ROLLUP keeps composite keys together and describes the grand total", () => {
  const result = analyze("SELECT status, customer_id, id, COUNT(*) AS n FROM orders "
    + "GROUP BY rollup((status, customer_id), id) ORDER BY id LIMIT 20");
  assert.deepEqual(result.risks, []);
  const card = result.explanation.clauses.find((c) => c.clause === "GROUP BY");
  assert.equal(card?.sql, "ROLLUP ((status, customer_id), id)");
  assert.match(card!.detail, /3 grouping sets.*grand total/);
  assert.match(card!.detail, /NULL/);
  assert.equal(renderQuery(parseSql(result.canonicalSql)), result.canonicalSql);
});

test("ordinary keys combined with two subtotal lists give six sets and no grand total", () => {
  const result = analyzeSql("SELECT region, year, month, channel, SUM(amount) AS total FROM sales "
    + "GROUP BY region, ROLLUP(year, month), GROUPING SETS ((channel), ())");
  assert.match(result.explanation.summary, /6 grouping sets/);
  assert.doesNotMatch(result.explanation.summary, /grand total/);
  assert.deepEqual(result.risks.map((r) => r.id), ["unbounded-result"]);
});

test("GROUPING SETS retains empty groups, repeated keys, order and expressions", () => {
  const sql = "SELECT COUNT(*) FROM orders GROUP BY grouping sets "
    + "((status, customer_id), status, (), (status), (COALESCE(status, 'other')), ((id + 1) * 2))";
  const result = analyze(sql);
  assert.match(result.canonicalSql, /GROUPING SETS \(\(status, customer_id\), \(status\), \(\), \(status\),/);
  assert.match(result.explanation.summary, /6 grouping sets.*grand total/);
  assert.equal(renderQuery(parseSql(result.canonicalSql)), result.canonicalSql);
});

test("an empty grouping set stays bounded, even when there are no grouping keys", () => {
  for (const group of ["()", "GROUPING SETS (())", "GROUPING SETS ((), ())"]) {
    const result = analyze("SELECT COUNT(*) FROM orders GROUP BY " + group);
    assert.deepEqual(result.risks, []);
    assert.match(result.explanation.summary, /grand total/);
    assert.doesNotMatch(result.explanation.summary, /Nothing caps/);
  }
  const missing = analyze("SELECT status, COUNT(*) FROM orders GROUP BY ()");
  assert.deepEqual(missing.risks.map((r) => r.id), ["ungrouped-column"]);
});

test("subtotal expressions support GROUPING, projection aliases and qualified keys", () => {
  for (const sql of [
    "SELECT GROUPING(o.status), COUNT(*) FROM orders o GROUP BY ROLLUP(status) HAVING GROUPING(status) = 0",
    "SELECT CASE WHEN GROUPING(LOWER(status)) = 1 THEN 'all' ELSE LOWER(status) END AS label, "
      + "COUNT(*) FROM orders GROUP BY GROUPING SETS ((LOWER(status)), ())",
    "SELECT LOWER(status) AS label, COUNT(*) FROM orders GROUP BY ROLLUP(label)",
    "SELECT GROUPING(status, id), COUNT(*) FROM orders GROUP BY GROUPING SETS ((status), (id))",
  ]) {
    assert.deepEqual(analyze(sql).risks.map((r) => r.id), ["unbounded-result"], sql);
  }
});

test("grouping compares literal values without folding case or losing numeric digits", () => {
  for (const [a, b] of [
    ["status = 'PAID'", "status = 'paid'"],
    ["COALESCE(status, 'O''Brien')", "COALESCE(status, 'o''brien')"],
    ["id + 9007199254740992", "id + 9007199254740993"],
    ["status = :Paid", "status = :paid"],
  ]) {
    const sql = `SELECT ${a} AS bucket, GROUPING(${a}) AS flag FROM orders GROUP BY CUBE(${b})`;
    const risks = analyze(sql).risks.map((r) => r.id);
    assert.ok(risks.includes("invalid-grouping"), sql);
    assert.ok(risks.includes("ungrouped-column"), sql);
  }
});

test("qualifying columns inside the same grouping expression preserves its identity", () => {
  const key = "LOWER(COALESCE(o.status, 'Other'))";
  const sql = `SELECT ${key} AS bucket, GROUPING(${key}) AS flag, COUNT(*) FROM orders o `
    + "GROUP BY ROLLUP(lower(coalesce(status, 'Other'))) "
    + `HAVING GROUPING(${key}) = 0 ORDER BY GROUPING(${key}) LIMIT 10`;
  for (const schema of [SAMPLE_SCHEMA, null]) {
    const result = analyzeSql(sql, schema);
    assert.deepEqual(result.risks.filter((r) => r.severity === "high"), []);
    assert.ok(result.canonicalSql.includes(key));
  }
  const joined = analyze("SELECT GROUPING(LOWER(a.status)) FROM orders a JOIN orders b ON a.id = b.id "
    + "GROUP BY ROLLUP(LOWER(b.status))");
  assert.ok(joined.risks.some((r) => r.id === "invalid-grouping"));
});

test("only the actual primary key in every grouping set determines other fields", () => {
  const sql = "SELECT o.total_cents, COUNT(*) AS n FROM orders o GROUP BY GROUPING SETS ";
  for (const keys of ["((id), (o.id, status))", "((o.id), (id))"]) {
    assert.ok(!analyze(sql + keys).risks.some((r) => r.id === "ungrouped-column"), keys);
  }
  for (const keys of ["((id), (id + 0))", "((o.id), (LOWER(status)))"]) {
    assert.ok(analyze(sql + keys).risks.some((r) => r.id === "ungrouped-column"), keys);
  }
});

test("strict review still checks keys inside each unit and each GROUPING argument", () => {
  for (const [sql, id, clause] of [
    ["SELECT COUNT(*) FROM orders GROUP BY ROLLUP(status, typo)", "unknown-column", "GROUP BY"],
    ["SELECT COUNT(*) FROM orders GROUP BY GROUPING SETS ((status, MAX(id)), ())", "aggregate-in-where", "GROUP BY"],
    ["SELECT SUM(id) + customer_id FROM orders GROUP BY ROLLUP(status)", "ungrouped-column", "SELECT"],
    ["SELECT GROUPING(id), COUNT(*) FROM orders GROUP BY ROLLUP(status)", "invalid-grouping", "SELECT"],
    ["SELECT COUNT(*) FROM orders GROUP BY ROLLUP(status) HAVING GROUPING(id) = 0", "invalid-grouping", "HAVING"],
    ["SELECT COUNT(*) FROM orders GROUP BY ROLLUP(status) ORDER BY GROUPING(id)", "invalid-grouping", "ORDER BY"],
  ]) {
    assert.ok(analyze(sql).risks.some((r) => r.id === id && r.severity === "high" && r.clause === clause), sql);
  }
});

test("primary keys determine fields only when present at every level", () => {
  const sql = "SELECT o.total_cents, COUNT(*) AS n FROM orders o GROUP BY ";
  for (const grouping of ["CUBE(o.id)", "ROLLUP(o.id)", "GROUPING SETS ((o.id), ())", "GROUPING SETS ((o.id, o.id), (status))"]) {
    assert.ok(analyze(sql + grouping).risks.some((r) => r.id === "ungrouped-column"), grouping);
  }
  for (const grouping of ["o.id, ROLLUP(status)", "GROUPING SETS ((o.id, status), (o.id))"]) {
    assert.ok(!analyze(sql + grouping).risks.some((r) => r.id === "ungrouped-column"), grouping);
  }
});

test("DISTINCT survives duplicate levels and a possible collision with a real NULL", () => {
  for (const grouping of ["CUBE(status)", "ROLLUP(status)", "GROUPING SETS ((status), (status))"]) {
    const result = analyze("SELECT DISTINCT status FROM orders WHERE id = 1 OR id = 2 GROUP BY " + grouping);
    assert.ok(!result.rewrites.suggestions.some((s) => s.id === "drop-redundant-distinct"));
    assert.match(result.rewrites.rewrittenSql!, /^SELECT DISTINCT status .*IN \(1, 2\) GROUP BY/);
    assert.equal(renderQuery(parseSql(result.rewrites.rewrittenSql!)), result.rewrites.rewrittenSql);
  }
});

test("rewriting an expression updates both its projection and subtotal key", () => {
  const expr = "id = 1 OR id = 2";
  const result = analyze(`SELECT (${expr}) AS bucket, GROUPING(${expr}) AS g, COUNT(*) AS n `
    + `FROM orders GROUP BY ROLLUP(${expr}) LIMIT 2`);
  assert.equal(result.rewrites.rewrittenSql?.match(/IN \(1, 2\)/g)?.length, 3);
  assert.deepEqual(analyze(result.rewrites.rewrittenSql!).risks.map((r) => r.id), ["limit-without-order"]);
});

test("subtotal syntax is contextual and stays local to its SELECT", () => {
  const sql = 'SELECT rollup, "grouping" FROM t GROUP BY rollup, "grouping"';
  assert.equal(parseSql(sql).core.groupBy[0].kind, "column");
  const nested = analyze("WITH t AS (SELECT COUNT(*) AS n FROM orders GROUP BY ROLLUP(typo)) SELECT n FROM t");
  assert.ok(nested.risks.some((r) => r.id === "unknown-column" && r.scope !== "Main query"));
  assert.doesNotMatch(nested.explanation.summary, /grand total/);
});

test("invalid and unsupported grouping forms fail with positions", () => {
  for (const [kind, groups] of Object.entries({
    invalid: ["CUBE()", "CUBE(())", "CUBE(a,)", "ROLLUP()", "ROLLUP(())", "GROUPING SETS ()", "ROLLUP(a,)", "GROUPING SETS ((a,), ())",
      "GROUPING SETS ((a)", "ROLLUP(*)", "GROUPING SETS ((),)"],
    unsupported: ["CUBE(ROLLUP(a))", "a, CUBE(CUBE(b))", "ROLLUP((cube(id)))", "GROUPING SETS ((ROLLUP(id)), ())"],
  })) {
    for (const clause of groups) {
      assert.throws(() => parseSql("SELECT COUNT(*) FROM t GROUP BY " + clause),
        (e: unknown) => e instanceof SqlRefusal && e.kind === kind && e.span !== null, clause);
    }
  }
});

test("CUBE treats each composite key as one independent choice", () => {
  const result = analyze("SELECT status, customer_id, id, GROUPING(id), COUNT(*) FROM orders "
    + "GROUP BY cube((status, customer_id), id) ORDER BY id LIMIT 20");
  assert.deepEqual(result.risks, []);
  const card = result.explanation.clauses.find((c) => c.clause === "GROUP BY");
  assert.equal(card?.sql, "CUBE ((status, customer_id), id)");
  assert.match(card!.detail, /4 grouping sets.*grand total.*independently/);
  assert.equal(renderQuery(parseSql(result.canonicalSql)), result.canonicalSql);
});

test("CUBE multiplies other subtotal choices without dropping fixed keys", () => {
  const result = analyzeSql("SELECT COUNT(*) FROM t GROUP BY cube, CUBE(a, b), ROLLUP(c, d)");
  assert.match(result.explanation.summary, /12 grouping sets/);
  assert.doesNotMatch(result.explanation.summary, /grand total/);
});

test("a wide CUBE stays compact and its count survives JSON export", () => {
  const keys = Array.from({ length: 64 }, (_, i) => "k" + i);
  const result = analyzeSql("SELECT COUNT(*) FROM t GROUP BY CUBE(" + keys.join(", ") + ")");
  assert.match(result.explanation.summary, /18446744073709551616 grouping sets/);
  assert.equal(result.query.core.groupBy.length, 1);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("large products are counted exactly without expanding any sets", () => {
  const list = Array.from({ length: 64 }, (_, i) => `ROLLUP(k${i})`);
  const result = analyzeSql("SELECT COUNT(*) FROM t GROUP BY " + list.join(", "));
  assert.match(result.explanation.summary, /18446744073709551616 grouping sets/);
  assert.equal(result.query.core.groupBy.length, 64);
  assert.doesNotThrow(() => JSON.stringify(result));
});
