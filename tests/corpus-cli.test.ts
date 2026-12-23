import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewCorpus, type CorpusReport } from "../src/corpus.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const clean = "SELECT id FROM orders WHERE status = 'private_value' ORDER BY id LIMIT 10";
const risky = "SELECT id FROM orders WHERE status = NULL ORDER BY id LIMIT 10";

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "sqlplain corpus "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(expected: number, ...args: string[]): string {
  const result = spawnSync(process.execPath, [cli, "corpus", ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /private_value|private_token|SELECT id FROM orders/i);
  return result.stdout;
}

test("corpus ranks risky queries first and keeps refusals visible even under strict mode", (t) => {
  const dir = directory(t);
  mkdirSync(join(dir, "nested"));
  writeFileSync(join(dir, "nested", "risk.SQL"), risky);
  writeFileSync(join(dir, "z.sql"), clean);
  writeFileSync(join(dir, "b.sql"), clean);
  writeFileSync(join(dir, "a.sql"), "SELECT id FROM 'private_token'");
  writeFileSync(join(dir, "ignored.sql.txt"), "invalid");
  const report: CorpusReport = JSON.parse(run(2, dir, "--format", "json", "--strict"));
  const { total, analyzed, refused, errors, highRisk } = report.summary;
  assert.deepEqual([total, analyzed, refused, errors, highRisk], [4, 3, 1, 0, 1]);
  assert.deepEqual(report.files.map((f) => f.path),
    ["nested/risk.SQL", "b.sql", "z.sql", "a.sql"]);
  const [first, second] = report.files;
  assert.ok(first.status === "analyzed" && second.status === "analyzed");
  assert.ok(first.riskIds.includes("null-comparison"));
  assert.ok(first.score < second.score);
  assert.equal(report.files[3].status, "refused");
  const text = run(2, dir);
  assert.ok(text.includes("nested/risk.SQL"));
  assert.ok(text.includes("a.sql"));
});

test("schema checks affect the strict exit code without suppressing the report", (t) => {
  const dir = directory(t);
  const schema = join(dir, "schema.json");
  writeFileSync(schema, JSON.stringify({ tables: { orders: { columns: { id: "bigint" } } } }));
  writeFileSync(join(dir, "check.sql"), "SELECT o.missing FROM orders o ORDER BY o.id LIMIT 5");
  run(0, dir, "--strict");
  run(0, dir, "--schema", schema);
  const report = JSON.parse(run(3, dir, "--schema", schema, "--format", "json", "--strict"));
  assert.ok(report.files[0].riskIds.includes("unknown-column"));
});

test("bad UTF-8 takes priority over refusals and strict findings without hiding either", (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "bad.sql"), new Uint8Array([0xc3, 0x28]));
  writeFileSync(join(dir, "write.sql"), "DELETE FROM orders WHERE status = 'private_token'");
  writeFileSync(join(dir, "ok.sql"), "\uFEFF" + risky);
  const output = run(1, dir, "--strict", "--format", "json");
  const report = JSON.parse(output);
  assert.deepEqual(report.summary, { total: 3, analyzed: 1, refused: 1, errors: 1, highRisk: 1 });
  assert.equal(report.files[1].kind, "encoding");
  assert.equal(report.files[2].kind, "unsupported");
  assert.equal(run(1, dir, "--format", "json"), output);
});

test("a directory cycle and a linked file are skipped", { skip: process.platform === "win32" }, (t) => {
  const dir = directory(t);
  writeFileSync(join(dir, "base.sql"), clean);
  symlinkSync(dir, join(dir, "back"));
  symlinkSync(join(dir, "base.sql"), join(dir, "copy.sql"));
  assert.deepEqual(reviewCorpus(dir).files.map((f) => f.path), ["base.sql"]);
});

test("empty and missing directories and invalid arguments fail as usage or file errors", (t) => {
  const dir = directory(t);
  run(1, dir);
  run(1, join(dir, "missing"));
  writeFileSync(join(dir, "valid.sql"), clean);
  run(0, dir, "--strict");
  run(1);
  run(1, dir, "--format", "xml");
  run(1, dir, "--schema");
  run(1, dir, "--format");
  run(1, dir, "--unknown");
  run(1, dir, "--strict", "--strict");
  run(1, dir, "--schema", "--strict");
  run(1, dir, dir);
});

function explain(expected: number, args: string[], input: string | Uint8Array = ""): string {
  const result = spawnSync(process.execPath, [cli, "explain", ...args], { input, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr || result.stdout);
  if (expected === 1) assert.equal(result.stdout, "");
  return result.stdout;
}

test("BOM-prefixed files, stdin and schemas give the same strict verdict", (t) => {
  const dir = directory(t);
  const file = join(dir, "query.sql");
  const schema = join(dir, "schema.json");
  const sql = "\uFEFFSELECT o.missing FROM orders o ORDER BY o.id LIMIT 5";
  writeFileSync(file, sql);
  writeFileSync(schema, '\uFEFF{"tables":{"orders":{"columns":{"id":"bigint"}}}}');
  const options = ["--schema", schema, "--strict", "--format", "json"];
  const report = JSON.parse(run(3, dir, ...options));
  assert.deepEqual(report.files[0].riskIds, ["unknown-column"]);
  const output = explain(3, [file, ...options]);
  assert.equal(explain(3, options, sql), output);
  assert.equal(explain(3, ["--sql", sql, ...options]), output);
  assert.equal(JSON.parse(output).score, report.files[0].score);
  writeFileSync(file, "\uFEFFDELETE FROM orders");
  run(2, dir, ...options);
  explain(2, [file, ...options]);
});

test("invalid UTF-8 inside a SQL literal or schema key is a file error", (t) => {
  const dir = directory(t);
  const file = join(dir, "query.sql");
  const schema = join(dir, "schema.json");
  const invalid = (left: string, right: string) =>
    Buffer.concat([Buffer.from(left), Buffer.from([0xff]), Buffer.from(right)]);
  const sql = invalid("SELECT '", "' AS label");
  writeFileSync(file, sql);
  assert.equal(JSON.parse(run(1, dir, "--format", "json")).files[0].kind, "encoding");
  explain(1, [file]);
  explain(1, ["-"], sql);

  writeFileSync(file, "SELECT id FROM orders ORDER BY id LIMIT 1");
  writeFileSync(schema, invalid('{"tables":{"orders":{"columns":{"id":"bigint","', '":"text"}}}}'));
  run(1, dir, "--schema", schema, "--strict");
  explain(1, [file, "--schema", schema, "--strict"]);
});

test("explain rejects a missing option value before falling back to stdin", () => {
  for (const option of ["--sql", "--schema", "--format"]) {
    explain(1, [option], clean);
    explain(1, [option, "--strict"], clean);
  }
  explain(0, ["--sql", "-- comment\nSELECT 1"]);
});

test("strict explain and corpus agree on a missing sort key", (t) => {
  const dir = directory(t);
  const file = join(dir, "query.sql");
  const schema = join(dir, "schema.json");
  writeFileSync(file, "SELECT o.id FROM orders o ORDER BY o.missing LIMIT 10");
  writeFileSync(schema, '{"tables":{"orders":{"columns":{"id":"bigint"}}}}');
  const args = ["--schema", schema, "--strict", "--format", "json"];
  const single = JSON.parse(explain(3, [file, ...args]));
  const batch = JSON.parse(run(3, dir, ...args));
  assert.equal(single.risks[0].clause, "ORDER BY");
  assert.equal(single.risks[0].evidence, "o.missing");
  assert.equal(batch.files[0].score, single.score);
  assert.deepEqual(batch.files[0].riskIds, ["unknown-column"]);
  assert.doesNotMatch(JSON.stringify(batch), /o\.missing/);
});
