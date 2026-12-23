// Review one file at a time. Only aggregate counts, rule IDs, relative
// paths and diagnostic locations survive into the report.
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { analyzeSql } from "./analyze.ts";
import { decodeUtf8 } from "./input.ts";
import type { Schema } from "./schema.ts";
import { SqlRefusal } from "./tokenizer.ts";

type FileResult = { path: string } & (
  | { status: "analyzed"; score: number; riskIds: string[]; highRisk: boolean }
  | { status: "refused"; kind: SqlRefusal["kind"]; line: number | null; column: number | null }
  | { status: "error"; kind: "read" | "encoding" | "analysis" }
);

export interface CorpusReport {
  summary: { total: number; analyzed: number; refused: number; errors: number; highRisk: number };
  files: FileResult[];
  unreadableDirectories: string[];
}

function reviewFile(root: string, path: string, schema: Schema | null): FileResult {
  let sql: string;
  try {
    const bytes = readFileSync(join(root, path));
    try {
      sql = decodeUtf8(bytes);
    } catch {
      return { path, status: "error", kind: "encoding" };
    }
  } catch {
    return { path, status: "error", kind: "read" };
  }

  try {
    const { risks, score } = analyzeSql(sql, schema);
    return {
      path, status: "analyzed", score,
      highRisk: risks.some((risk) => risk.severity === "high"),
      riskIds: [...new Set(risks.map((risk) => risk.id))].sort(),
    };
  } catch (error) {
    // A parser message may quote an identifier or a literal from the input.
    if (error instanceof SqlRefusal) {
      return {
        path, status: "refused", kind: error.kind,
        line: error.span?.line ?? null, column: error.span?.column ?? null,
      };
    }
    return { path, status: "error", kind: "analysis" };
  }
}

export function reviewCorpus(directory: string, schema: Schema | null = null): CorpusReport {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a directory, not a file or link.");
  const files: FileResult[] = [];
  const unreadableDirectories: string[] = [];
  const pending = [""];
  while (pending.length) {
    const prefix = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, prefix), { withFileTypes: true });
    } catch {
      unreadableDirectories.push(prefix || ".");
      continue;
    }
    for (const entry of entries) {
      const path = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && /\.sql$/i.test(entry.name)) files.push(reviewFile(root, path, schema));
    }
  }
  // The single-query score starts at 100 and falls with risk. Avoid
  // localeCompare so the same checkout ranks identically across machines.
  files.sort((a, b) => {
    const left = a.status === "analyzed" ? a.score : Infinity;
    const right = b.status === "analyzed" ? b.score : Infinity;
    if (left !== right) return left - right;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  const summary = { total: files.length, analyzed: 0, refused: 0, errors: 0, highRisk: 0 };
  for (const file of files) {
    if (file.status === "analyzed") {
      summary.analyzed++;
      if (file.highRisk) summary.highRisk++;
    } else if (file.status === "refused") summary.refused++;
    else summary.errors++;
  }
  return { summary, files, unreadableDirectories: unreadableDirectories.sort() };
}

export function corpusExitCode(report: CorpusReport, strict: boolean): number {
  const s = report.summary;
  if (!s.total || s.errors || report.unreadableDirectories.length) return 1;
  if (s.refused) return 2;
  return strict && s.highRisk ? 3 : 0;
}

export function renderCorpus(report: CorpusReport): string {
  const s = report.summary;
  const lines = [
    `${s.total} SQL files, ${s.analyzed} analyzed, ${s.highRisk} high risk, ${s.refused} refused, ${s.errors} errors`,
    "Score  File and findings (lower scores need review first)",
  ];
  for (const file of report.files) {
    const path = JSON.stringify(file.path);
    if (file.status === "analyzed") {
      lines.push(`${String(file.score).padStart(5)}  ${path}  ${file.highRisk ? "[high] " : ""}${file.riskIds.join(", ") || "clean"}`);
    } else if (file.status === "refused") {
      const location = file.line === null ? "" : ` at ${file.line}:${file.column}`;
      lines.push(`    -  ${path}  refused (${file.kind})${location}`);
    } else {
      lines.push(`    -  ${path}  error (${file.kind})`);
    }
  }
  for (const dir of report.unreadableDirectories) lines.push(`Unreadable directory ${JSON.stringify(dir)}`);
  return lines.join("\n");
}
