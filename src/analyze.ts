// One entry point: SQL text in, explanation plus risks plus rewrite
// suggestions out. Refusals propagate as SqlRefusal so callers can tell
// an unsupported statement from a malformed one.

import type { Query } from "./ast.ts";
import { renderQuery } from "./ast.ts";
import type { Explanation } from "./explain.ts";
import { explainQuery } from "./explain.ts";
import { parseSql } from "./parser.ts";
import type { Risk } from "./risks.ts";
import { findRisks, riskScore } from "./risks.ts";
import type { RewriteResult } from "./rewrite.ts";
import { suggestRewrites } from "./rewrite.ts";
import type { Schema } from "./schema.ts";

export interface Analysis {
  sql: string;
  canonicalSql: string;
  query: Query;
  explanation: Explanation;
  risks: Risk[];
  score: number;
  rewrites: RewriteResult;
}

export function analyzeSql(sql: string, schema: Schema | null = null): Analysis {
  const query = parseSql(sql);
  const explanation = explainQuery(query, schema);
  const risks = findRisks(query, schema, sql);
  const rewrites = suggestRewrites(query, risks, schema, sql);
  return {
    sql,
    canonicalSql: renderQuery(query),
    query,
    explanation,
    risks,
    score: riskScore(risks),
    rewrites,
  };
}

export function renderTextReport(analysis: Analysis): string {
  const lines: string[] = [];
  lines.push("Summary");
  lines.push(analysis.explanation.summary);
  lines.push("");
  lines.push(`Risk score: ${analysis.score} of 100`);
  lines.push("");
  lines.push("Clauses");
  for (const card of analysis.explanation.clauses) {
    lines.push(`[${card.scope}] ${card.clause}: ${card.title}`);
    lines.push(`  ${card.detail}`);
  }
  lines.push("");
  if (analysis.risks.length === 0) {
    lines.push("Risks: none found.");
  } else {
    lines.push("Risks");
    for (const risk of analysis.risks) {
      lines.push(`- [${risk.severity}] ${risk.id} (${risk.scope}, ${risk.clause}): ${risk.evidence}`);
      lines.push(`  ${risk.message}`);
      lines.push(`  Fix: ${risk.fix}`);
    }
  }
  lines.push("");
  if (analysis.rewrites.suggestions.length === 0) {
    lines.push("Rewrite suggestions: none.");
  } else {
    lines.push("Rewrite suggestions");
    for (const s of analysis.rewrites.suggestions) {
      lines.push(`- ${s.safe ? "safe" : "advisory"}: ${s.title}`);
      lines.push(`  ${s.rationale}`);
      lines.push(`  Before: ${s.before}`);
      lines.push(`  After: ${s.after}`);
    }
  }
  if (analysis.rewrites.rewrittenSql) {
    lines.push("");
    lines.push("Rewritten query (safe rewrites applied)");
    lines.push(analysis.rewrites.rewrittenSql);
  }
  return lines.join("\n");
}

export function renderMarkdownReport(analysis: Analysis): string {
  const lines: string[] = [];
  lines.push("# Query explanation");
  lines.push("");
  lines.push(analysis.explanation.summary);
  lines.push("");
  lines.push(`Risk score: **${analysis.score} of 100**`);
  lines.push("");
  lines.push("## Clauses");
  lines.push("");
  for (const card of analysis.explanation.clauses) {
    lines.push(`### ${card.scope} - ${card.clause}: ${card.title}`);
    lines.push("");
    lines.push(card.detail);
    lines.push("");
  }
  lines.push("## Risks");
  lines.push("");
  if (analysis.risks.length === 0) {
    lines.push("None found.");
  } else {
    for (const risk of analysis.risks) {
      lines.push(`- **${risk.severity}** \`${risk.id}\` (${risk.scope}, ${risk.clause}): ${risk.evidence}`);
      lines.push(`  ${risk.message} Fix: ${risk.fix}`);
    }
  }
  lines.push("");
  lines.push("## Rewrite suggestions");
  lines.push("");
  if (analysis.rewrites.suggestions.length === 0) {
    lines.push("None.");
  } else {
    for (const s of analysis.rewrites.suggestions) {
      lines.push(`- **${s.safe ? "safe" : "advisory"}**: ${s.title}. ${s.rationale}`);
      lines.push(`  Before: \`${s.before}\` After: \`${s.after}\``);
    }
  }
  if (analysis.rewrites.rewrittenSql) {
    lines.push("");
    lines.push("## Rewritten query");
    lines.push("");
    lines.push("```sql");
    lines.push(analysis.rewrites.rewrittenSql);
    lines.push("```");
  }
  return lines.join("\n");
}

export function analysisToJson(analysis: Analysis): Record<string, unknown> {
  return {
    summary: analysis.explanation.summary,
    canonicalSql: analysis.canonicalSql,
    score: analysis.score,
    tables: analysis.explanation.tables,
    outputColumns: analysis.explanation.outputColumns,
    clauses: analysis.explanation.clauses,
    risks: analysis.risks,
    suggestions: analysis.rewrites.suggestions,
    rewrittenSql: analysis.rewrites.rewrittenSql,
  };
}
