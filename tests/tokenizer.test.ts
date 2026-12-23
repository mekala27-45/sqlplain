import assert from "node:assert/strict";
import { test } from "node:test";
import { SqlRefusal, tokenize } from "../src/tokenizer.ts";

test("keywords, identifiers, and operators tokenize with spans", () => {
  const tokens = tokenize("SELECT o.id FROM orders o WHERE o.total_cents >= 100");
  assert.equal(tokens[0].upper, "SELECT");
  assert.equal(tokens[0].kind, "keyword");
  assert.ok(tokens.some((t) => t.text === ">="));
  assert.ok(tokens.every((t) => t.span.line === 1));
});

test("comments are stripped and cannot hide a second statement", () => {
  const tokens = tokenize("SELECT id -- DROP TABLE orders\nFROM orders /* note */ LIMIT 1");
  assert.ok(!tokens.some((t) => t.upper === "DROP"));
  assert.equal(tokens.filter((t) => t.upper === "SELECT").length, 1);
});

test("string literals keep doubled quote escapes", () => {
  const tokens = tokenize("SELECT 'it''s paid'");
  const str = tokens.find((t) => t.kind === "string");
  assert.equal(str?.text, "'it''s paid'");
});

test("parameters in three styles tokenize", () => {
  const tokens = tokenize("SELECT * FROM t WHERE a = ? AND b = $1 AND c = :status");
  const params = tokens.filter((t) => t.kind === "parameter").map((t) => t.text);
  assert.deepEqual(params, ["?", "$1", ":status"]);
});

test("cast operator is not a parameter", () => {
  const tokens = tokenize("SELECT total::text FROM orders");
  assert.ok(tokens.some((t) => t.text === "::"));
  assert.ok(!tokens.some((t) => t.kind === "parameter"));
});

test("quoted identifiers keep their inner name", () => {
  const tokens = tokenize('SELECT "order", `select`, [from] FROM t');
  const quoted = tokens.filter((t) => t.kind === "quotedIdentifier");
  assert.equal(quoted.length, 3);
});

test("unterminated string is refused with position", () => {
  assert.throws(
    () => tokenize("SELECT 'paid"),
    (error: unknown) => error instanceof SqlRefusal && error.kind === "invalid"
      && error.span?.line === 1,
  );
});

test("unterminated block comment is refused", () => {
  assert.throws(() => tokenize("SELECT id /* oops"), SqlRefusal);
});

test("line numbers track across lines", () => {
  const tokens = tokenize("SELECT id\nFROM orders\nWHERE status = 'paid'");
  const where = tokens.find((t) => t.upper === "WHERE");
  assert.equal(where?.span.line, 3);
});
