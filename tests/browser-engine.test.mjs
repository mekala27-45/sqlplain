import assert from "node:assert/strict";
import { test } from "node:test";
import { EVAL_CASES } from "../src/evaluate.ts";
import * as cli from "../src/analyze.ts";
import * as browser from "../docs/engine/analyze.js";
import { SAMPLE_SCHEMA as cliSchema } from "../src/schema.ts";
import { SAMPLE_SCHEMA as browserSchema } from "../docs/engine/schema.js";

function result(engine, sql, schema) {
  try {
    return engine.analysisToJson(engine.analyzeSql(sql, schema));
  } catch (error) {
    if (!error.kind) throw error;
    return { kind: error.kind, message: error.message, span: error.span };
  }
}

test("published browser engine matches CLI reports and refusals", () => {
  for (const { sql, useSchema } of EVAL_CASES) {
    assert.deepEqual(result(browser, sql, useSchema ? browserSchema : null),
      result(cli, sql, useSchema ? cliSchema : null), sql);
  }
});
