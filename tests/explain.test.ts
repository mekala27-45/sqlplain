import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisToJson, analyzeSql, renderMarkdownReport, renderTextReport } from "../src/analyze.ts";
import { main, parseExplainArgs } from "../src/cli.ts";
import { runEvaluation } from "../src/evaluate.ts";
import { parseSchema, parseSchemaJson, SAMPLE_SCHEMA } from "../src/schema.ts";
import { SqlRefusal } from "../src/tokenizer.ts";

test("summary names sources, filter, grouping, and cap", () => {
  const analysis = analyzeSql(
    "SELECT c.segment, sum(o.total_cents) AS revenue FROM customers c "
    + "JOIN orders o ON o.customer_id = c.id WHERE o.status = 'paid' "
    + "GROUP BY c.segment ORDER BY revenue DESC LIMIT 10",
    SAMPLE_SCHEMA,
  );
  const summary = analysis.explanation.summary;
  assert.ok(summary.includes("customers"));
  assert.ok(summary.includes("grouped by c.segment"));
  assert.ok(summary.includes("At most 10 rows"));
});

test("clause cards cover each present clause", () => {
  const analysis = analyzeSql(
    "SELECT status, count(*) AS n FROM orders WHERE total_cents > 0 "
    + "GROUP BY status HAVING count(*) > 1 ORDER BY n DESC LIMIT 5",
    SAMPLE_SCHEMA,
  );
  const clauses = analysis.explanation.clauses.map((c) => c.clause);
  for (const expected of ["SELECT", "FROM", "WHERE", "GROUP BY", "HAVING", "ORDER BY", "LIMIT"]) {
    assert.ok(clauses.includes(expected), expected);
  }
});

test("text, markdown, and json reports carry the same findings", () => {
  const analysis = analyzeSql("SELECT * FROM orders", SAMPLE_SCHEMA);
  assert.ok(renderTextReport(analysis).includes("select-star"));
  assert.ok(renderMarkdownReport(analysis).includes("select-star"));
  const json = analysisToJson(analysis);
  assert.equal(json.score, analysis.score);
  assert.ok(Array.isArray(json.risks));
});

test("schema parsing accepts compact and detailed columns", () => {
  const schema = parseSchema({
    tables: {
      t: { columns: { id: "bigint", name: { type: "text", nullable: false } }, primaryKey: ["id"] },
    },
  });
  assert.equal(schema.tables.get("t")?.columns.get("id")?.category, "numeric");
  assert.equal(schema.tables.get("t")?.columns.get("name")?.nullable, false);
});

test("invalid schema is refused with a reason", () => {
  assert.throws(() => parseSchemaJson("{not json"), SqlRefusal);
  assert.throws(() => parseSchema({ tables: {} }), SqlRefusal);
  assert.throws(
    () => parseSchema({ tables: { t: { columns: { id: "bigint" }, primaryKey: ["nope"] } } }),
    SqlRefusal,
  );
});

test("evaluation gates pass on the labeled set", () => {
  const result = runEvaluation();
  assert.deepEqual(result.failures, []);
  assert.equal(result.riskExactRate, 1);
  assert.equal(result.refusalRate, 1);
});

test("cli argument parsing handles sql, schema, format, strict", () => {
  const options = parseExplainArgs([
    "--sql", "SELECT 1", "--schema", "s.json", "--format", "json", "--strict",
  ]);
  assert.equal(options.sql, "SELECT 1");
  assert.equal(options.schemaPath, "s.json");
  assert.equal(options.format, "json");
  assert.equal(options.strict, true);
});

test("cli main returns usage code for unknown commands", () => {
  assert.equal(main(["frobnicate"]), 1);
  assert.equal(main(["help"]), 0);
});
