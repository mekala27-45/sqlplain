import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { analyzeSql } from "../src/analyze.ts";
import { columnRefs } from "../src/ast.ts";
import { parseSql } from "../src/parser.ts";

// Execute only fixed synthetic examples in a fresh, in-memory database.
function checkRows(sql: string): string | null {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t(id INTEGER, a INTEGER, b INTEGER)");
    db.exec("INSERT INTO t VALUES (1, 1, 1), (2, 1, 2), (3, NULL, 3)");
    const original = db.prepare(sql);
    const expected = original.all();
    const { rewrittenSql } = analyzeSql(sql).rewrites;
    if (rewrittenSql !== null) {
      parseSql(rewrittenSql);
      const edited = db.prepare(rewrittenSql);
      assert.deepEqual(edited.columns(), original.columns(), rewrittenSql);
      assert.deepEqual(edited.all(), expected, rewrittenSql);
    }
    return rewrittenSql;
  } finally {
    db.close();
  }
}

test("OR to IN produces a rewrite that preserves rows", () => {
  const sql = checkRows("SELECT id FROM t WHERE b = 1 OR b = 3 ORDER BY id");
  assert.match(sql ?? "", /\bIN\s*\(/i);
});

for (const op of ["=", "<>"]) {
  test(`rewriting an OR chain preserves the unknown result of a ${op} NULL`, () => {
    const sql = checkRows(`SELECT id FROM t WHERE a ${op} NULL AND (b = 1 OR b = 3) ORDER BY id`);
    assert.ok(sql?.includes("b IN (1, 3)"));
  });
}

test("repeating a selected column does not cover the missing GROUP BY key", () => {
  checkRows("SELECT DISTINCT a AS x, a AS y FROM t GROUP BY a, b ORDER BY a");
});

test("a comma join cannot move a future alias into an earlier ON clause", () => {
  const sql = checkRows(
    "SELECT a.id FROM t a, t b, t c WHERE b.id = c.id AND a.id = b.id ORDER BY a.id",
  );
  // SQLite can accept forward references in inner joins, so check scope too.
  if (!sql) return;
  const from = parseSql(sql).core.from;
  assert.ok(from);
  const available = new Set([from.base.alias]);
  for (const join of from.joins) {
    available.add(join.table.alias);
    for (const ref of join.on ? columnRefs(join.on) : []) {
      if (ref.table) assert.ok(available.has(ref.table), sql);
    }
  }
});

test("casting a decimal string to INTEGER can change its numeric value", () => {
  checkRows("SELECT id FROM t WHERE id = CAST('1.75' AS INTEGER) ORDER BY id");
});

for (const sql of [
  "SELECT id FROM t WHERE 10 + (a = 1 OR a = 2) = 11 ORDER BY id",
  "SELECT id FROM t WHERE (a IS NULL) + 1 = 2 AND (b = 1 OR b = 3) ORDER BY id",
  "SELECT 10 + (b >= 1 AND b <= 3) AS x FROM t ORDER BY id",
  "SELECT -(-b) AS x FROM t WHERE a = 1 OR a = 2 ORDER BY id",
  "SELECT SUM(b) OVER w AS x FROM t WHERE b = 1 OR b = 3 WINDOW w AS (ORDER BY id) ORDER BY id",
  "SELECT TRUE AND b AS x FROM t WHERE b = 1 OR b = 3 ORDER BY id",
  "SELECT id FROM t WHERE NULL = NULL AND (b = 1 OR b = 3) ORDER BY id",
  "SELECT id FROM t WHERE CAST('1.75' AS INTEGER) = id AND (b = 1 OR b = 3) ORDER BY id",
  "SELECT a.id FROM t a, t b WHERE a.id = b.id AND a.b >= 2 AND a.b <= 3 ORDER BY a.id",
]) {
  test(`a combined rewrite preserves values and row order for ${sql}`, () => {
    assert.ok(checkRows(sql), "expected a structural rewrite");
  });
}

test("a rewrite must preserve inferred column names, including in nested projections", () => {
  for (const sql of [
    "SELECT a = 1 OR a = 2 FROM t ORDER BY id",
    "SELECT a+1 FROM t WHERE b = 1 OR b = 2",
    "SELECT * FROM (SELECT a+1 FROM t WHERE b = 1 OR b = 2) AS sub",
    "WITH c AS (SELECT a+1 FROM t) SELECT * FROM c WHERE 1 = 1 AND 2 = 2",
    "SELECT a+1 FROM t WHERE b = 99 OR b = 100",
  ]) {
    const { rewrittenSql, suggestions } = analyzeSql(sql).rewrites;
    assert.equal(rewrittenSql, null, sql);
    assert.ok(suggestions.some(s => s.id === "or-to-in" || s.id === "drop-true-conjunct"), sql);
    assert.ok(suggestions.every(s => !s.applied && !s.safe), sql);
  }
});

test("stable projection names still allow structural edits", () => {
  for (const sql of [
    "SELECT a = 1 OR a = 2 AS flag FROM t ORDER BY id",
    "SELECT a + 1 FROM t WHERE b = 1 OR b = 2 ORDER BY id",
    "SELECT a + 1 FROM t WHERE b = 99 OR b = 100 ORDER BY id",
    "SELECT a+1 AS n FROM t WHERE b = 1 OR b = 2 ORDER BY id",
  ]) {
    assert.match(checkRows(sql) ?? "", / IN \(/);
  }
});
