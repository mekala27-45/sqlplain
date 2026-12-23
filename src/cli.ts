// Command line interface.
// Commands: demo, eval, explain, corpus. Explain reads SQL from a file, from
// --sql, or from standard input, with an optional JSON schema for
// column resolution and type checks. Nothing here opens a database
// connection; the query is read, never run.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { decodeUtf8 } from "./input.ts";
import { corpusExitCode, renderCorpus, reviewCorpus } from "./corpus.ts";
import { analysisToJson, analyzeSql, renderMarkdownReport, renderTextReport } from "./analyze.ts";
import { renderEvaluation, runEvaluation } from "./evaluate.ts";
import { parseSchemaJson, SAMPLE_SCHEMA } from "./schema.ts";
import { SqlRefusal } from "./tokenizer.ts";

export const DEMO_RISKY = [
  "SELECT *",
  "FROM customers c, orders o",
  "WHERE lower(c.email) = 'A@EXAMPLE.COM'",
  "  AND o.customer_id = NULL",
  "  AND c.name LIKE '%ann%'",
].join("\n");

export const DEMO_CLEAN = [
  "WITH paid AS (",
  "  SELECT customer_id, sum(total_cents) AS revenue",
  "  FROM orders",
  "  WHERE status = 'paid'",
  "  GROUP BY customer_id",
  ")",
  "SELECT c.segment, c.name, p.revenue,",
  "       rank() OVER (PARTITION BY c.segment ORDER BY p.revenue DESC) AS revenue_rank",
  "FROM customers c",
  "JOIN paid p ON p.customer_id = c.id",
  "ORDER BY p.revenue DESC",
  "LIMIT 20",
].join("\n");

export function cmdDemo(): number {
  console.log("sqlplain demo: one risky query, one clean query, sample schema");
  console.log("=".repeat(64));
  console.log("\nRisky query\n");
  console.log(DEMO_RISKY);
  console.log("");
  console.log(renderTextReport(analyzeSql(DEMO_RISKY, SAMPLE_SCHEMA)));
  console.log("\n" + "=".repeat(64));
  console.log("\nClean query\n");
  console.log(DEMO_CLEAN);
  console.log("");
  console.log(renderTextReport(analyzeSql(DEMO_CLEAN, SAMPLE_SCHEMA)));
  return 0;
}

export function cmdEval(): number {
  const result = runEvaluation();
  console.log(renderEvaluation(result));
  return result.failures.length === 0 ? 0 : 1;
}

interface ExplainOptions {
  sql: string;
  schemaPath: string | null;
  format: "text" | "json" | "markdown";
  strict: boolean;
}

function optionValue(arg: string, value: string | undefined): string {
  // Inline SQL can start with a line comment followed by a query.
  if (!value || (value.startsWith("--") && !(arg === "--sql" && value.includes("\n")))) {
    throw new Error(`Missing value for ${arg}.`);
  }
  return value;
}

export function parseExplainArgs(args: string[]): ExplainOptions {
  let sql: string | null = null;
  let file: string | null = null;
  let schemaPath: string | null = null;
  let format: ExplainOptions["format"] = "text";
  let strict = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--sql") {
      sql = optionValue(arg, args[++i]).replace(/^\uFEFF/, "");
    } else if (arg === "--schema") {
      schemaPath = optionValue(arg, args[++i]);
    } else if (arg === "--format") {
      const value = optionValue(arg, args[++i]);
      if (value !== "text" && value !== "json" && value !== "markdown") {
        throw new Error(`Unknown format ${value}. Use text, json, or markdown.`);
      }
      format = value;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "-") {
      file = "-";
    } else if (!arg.startsWith("--") && file === null) {
      file = arg;
    } else {
      throw new Error(`Unknown argument ${arg}.`);
    }
  }
  if (sql === null) {
    sql = decodeUtf8(readFileSync(file === null || file === "-" ? 0 : file));
  }
  return { sql, schemaPath, format, strict };
}

export function cmdExplain(args: string[]): number {
  const options = parseExplainArgs(args);
  const schema = options.schemaPath
    ? parseSchemaJson(decodeUtf8(readFileSync(options.schemaPath)))
    : null;
  const analysis = analyzeSql(options.sql, schema);
  if (options.format === "json") {
    console.log(JSON.stringify(analysisToJson(analysis), null, 2));
  } else if (options.format === "markdown") {
    console.log(renderMarkdownReport(analysis));
  } else {
    console.log(renderTextReport(analysis));
  }
  if (options.strict && analysis.risks.some((r) => r.severity === "high")) return 3;
  return 0;
}

export function cmdCorpus(args: string[]): number {
  let directory: string | undefined;
  let schemaPath: string | undefined;
  let format: "text" | "json" = "text";
  let strict = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) {
      if (directory !== undefined) throw new Error("Provide one SQL directory.");
      directory = arg;
      continue;
    }
    if (seen.has(arg)) throw new Error("Duplicate corpus option.");
    seen.add(arg);
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--format" || arg === "--schema") {
      const value = optionValue(arg, args[++i]);
      if (arg === "--schema") schemaPath = value;
      else if (value === "text" || value === "json") format = value;
      else throw new Error("Use text or json for corpus output.");
    } else {
      throw new Error("Unknown corpus option. Use --schema, --format or --strict.");
    }
  }
  if (!directory) throw new Error("Provide a directory containing .sql files.");

  let schema = null;
  if (schemaPath) {
    try {
      schema = parseSchemaJson(decodeUtf8(readFileSync(schemaPath)));
    } catch {
      throw new Error("Cannot read or parse the corpus schema.");
    }
  }
  const report = reviewCorpus(directory, schema);
  console.log(format === "json" ? JSON.stringify(report, null, 2) : renderCorpus(report));
  return corpusExitCode(report, strict);
}

const USAGE = [
  "sqlplain: plain language SQL explanation with risk flags and safe rewrites",
  "",
  "Usage:",
  "  node src/cli.ts demo",
  "  node src/cli.ts eval",
  "  node src/cli.ts corpus <directory> [--schema file.json] [--format text|json] [--strict]",
  "  node src/cli.ts explain [query.sql] [--schema schema.json]",
  "                          [--format text|json|markdown] [--strict]",
  "  node src/cli.ts explain --sql \"SELECT ...\"",
  "",
  "With no file, explain reads SQL from standard input.",
  "Exit codes: 0 explained, 1 usage or file error, 2 query refused,",
  "3 high severity risk found under --strict.",
].join("\n");

export function main(argv: string[]): number {
  const [command, ...rest] = argv;
  try {
    if (command === "demo") return cmdDemo();
    if (command === "eval") return cmdEval();
    if (command === "corpus") return cmdCorpus(rest);
    if (command === "explain") return cmdExplain(rest);
    console.log(USAGE);
    return command === undefined || command === "help" || command === "--help" ? 0 : 1;
  } catch (error) {
    if (error instanceof SqlRefusal) {
      const where = error.span ? ` at line ${error.span.line}, column ${error.span.column}` : "";
      console.error(`Refused (${error.kind})${where}: ${error.message}`);
      return 2;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
