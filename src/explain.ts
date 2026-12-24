// Clause by clause explanation in plain language. The summary answers
// what rows come back and why; the clause cards keep the evidence next
// to each claim so a reader can check the explanation against the SQL.

import type { Expr, Query, SelectCore } from "./ast.ts";
import {
  conjuncts, exprContains, isAggregateCall, isGrouping, renderExpr, renderGroupBy, renderOrderItem,
  scopeRefs, tableAlias, walkExpr,
} from "./ast.ts";
import type { CoreScope } from "./scope.ts";
import { collectScopes } from "./scope.ts";
import type { Schema } from "./schema.ts";

export interface ClauseCard {
  scope: string;
  clause: string;
  title: string;
  detail: string;
  sql: string;
}

export interface Explanation {
  summary: string;
  clauses: ClauseCard[];
  tables: string[];
  outputColumns: string[];
  hasAggregate: boolean;
  hasWindow: boolean;
  hasSubquery: boolean;
  joinCount: number;
}

function describeExpr(expr: Expr): string {
  return renderExpr(expr);
}

function itemKind(expr: Expr): string {
  if (expr.kind === "star") return "every column";
  if (exprContains(expr, (e) => e.kind === "window")) return "window calculation";
  if (exprContains(expr, isAggregateCall)) return "aggregate";
  if (expr.kind === "case") return "conditional value";
  if (expr.kind === "scalarSubquery") return "value from a subquery";
  if (expr.kind === "column") return "column";
  if (expr.kind === "literal") return "constant";
  return "computed value";
}

function joinPhrase(type: string): string {
  switch (type) {
    case "left": return "keeps every row from the left side and fills missing matches with NULL";
    case "right": return "keeps every row from the right side and fills missing matches with NULL";
    case "full": return "keeps unmatched rows from both sides, filling gaps with NULL";
    case "cross": return "pairs every row with every row on the other side";
    case "comma": return "pairs rows across both tables, with any matching rule left to WHERE";
    default: return "keeps only rows that match on both sides";
  }
}

export function coreHasAggregate(core: SelectCore): boolean {
  return core.items.some((i) => exprContains(i.expr, isAggregateCall))
    || (core.having ? exprContains(core.having, isAggregateCall) : false);
}

export function coreHasWindow(core: SelectCore): boolean {
  return core.items.some((i) => exprContains(i.expr, (e) => e.kind === "window"));
}

// Count grouping sets without materializing their Cartesian product.
// Repeated levels count separately. A plain key prevents a global total.
function groupingSummary(core: SelectCore): string {
  let count = 1n;
  let grandTotal = true;
  for (const item of core.groupBy) {
    if (!isGrouping(item)) {
      grandTotal = false;
    } else if (item.kind === "cube") {
      count *= 2n ** BigInt(item.groups.length);
    } else if (item.kind === "rollup") {
      count *= BigInt(item.groups.length + 1);
    } else {
      count *= BigInt(item.groups.length);
      if (!item.groups.some((keys) => keys.length === 0)) grandTotal = false;
    }
  }
  return `It computes ${count} grouping set${count === 1n ? "" : "s"} before HAVING and DISTINCT`
    + (grandTotal ? ", including a grand total." : ".");
}

function explainScope(scope: CoreScope, cards: ClauseCard[]): void {
  const { core, query, label } = scope;

  for (const cte of query.ctes) {
    cards.push({
      scope: label, clause: "WITH", title: `Prepares ${cte.name} first`,
      detail: query.recursive
        ? "A recursive common table expression. The first branch seeds the result and later branches build on rows already produced, so a stopping condition decides when it ends."
        : "A named intermediate result. The main query reads it like a table, which keeps each step reviewable on its own.",
      sql: cte.name + (cte.columns ? ` (${cte.columns.join(", ")})` : ""),
    });
  }

  const itemLines = core.items.map((item) => {
    const name = item.alias ?? describeExpr(item.expr);
    return `${name} (${itemKind(item.expr)})`;
  });
  cards.push({
    scope: label, clause: "SELECT",
    title: core.distinct ? "Returns distinct rows" : "Returns one row per result",
    detail: (core.distinct
      ? "Duplicate result rows collapse into one after every column is computed. "
      : "")
      + `Output columns: ${itemLines.join(", ")}.`,
    sql: core.items.map((i) => describeExpr(i.expr) + (i.alias ? ` AS ${i.alias}` : "")).join(", "),
  });

  if (core.from) {
    const base = core.from.base;
    const baseName = base.kind === "subquery"
      ? `the subquery aliased ${base.alias}`
      : `${base.name}${base.alias && base.alias !== base.name ? ` as ${base.alias}` : ""}`;
    let detail = `Reads from ${baseName}.`;
    for (const join of core.from.joins) {
      const target = join.table.kind === "subquery"
        ? `subquery ${join.table.alias}`
        : `${join.table.name}${join.table.alias && join.table.alias !== join.table.name ? ` as ${join.table.alias}` : ""}`;
      detail += ` ${join.type.toUpperCase()} JOIN ${target} ${joinPhrase(join.type)}`;
      if (join.on) detail += ` where ${describeExpr(join.on)}`;
      if (join.using) detail += ` on matching ${join.using.join(", ")}`;
      detail += ".";
    }
    cards.push({
      scope: label, clause: "FROM",
      title: core.from.joins.length === 0
        ? "Reads one source"
        : `Combines ${core.from.joins.length + 1} sources`,
      detail,
      sql: scopeRefs(core).map((r) => tableAlias(r)).join(", "),
    });
  }

  if (core.where) {
    const parts = conjuncts(core.where);
    cards.push({
      scope: label, clause: "WHERE", title: "Filters rows before grouping",
      detail: parts.length > 1
        ? `A row survives only when all of these hold: ${parts.map(describeExpr).join("; ")}. Rows where a condition is unknown because of NULL are dropped, not kept.`
        : `A row survives only when ${describeExpr(core.where)} is true. Rows where it is unknown because of NULL are dropped, not kept.`,
      sql: describeExpr(core.where),
    });
  }

  if (core.groupBy.some(isGrouping)) {
    const details = [groupingSummary(core)];
    if (core.groupBy.some((item) => item.kind === "rollup")) {
      details.push("ROLLUP starts with all its keys and drops one unit at a time from the right.");
    }
    if (core.groupBy.some((item) => item.kind === "cube")) {
      details.push("CUBE includes or omits each unit independently. Keys in a tuple stay together.");
    }
    details.push("Comma-separated items combine every choice. Repeated sets can repeat rows.");
    details.push("An omitted key appears as NULL. GROUPING(key) distinguishes it from a NULL in the data.");
    cards.push({
      scope: label, clause: "GROUP BY", title: "Computes separate groups for each set",
      detail: details.join(" "), sql: renderGroupBy(core.groupBy),
    });
  } else if (core.groupBy.length > 0) {
    cards.push({
      scope: label, clause: "GROUP BY", title: "Collapses rows into groups",
      detail: `Rows sharing the same ${renderGroupBy(core.groupBy)} become one result row, and aggregates in SELECT are computed per group.`,
      sql: renderGroupBy(core.groupBy),
    });
  } else if (coreHasAggregate(core)) {
    cards.push({
      scope: label, clause: "GROUP BY", title: "Aggregates the whole result",
      detail: "There is no GROUP BY, so every surviving row feeds one aggregate result. Even with no matching rows, most aggregates still return a single row.",
      sql: "(none)",
    });
  }

  if (core.having) {
    cards.push({
      scope: label, clause: "HAVING", title: "Filters groups after aggregation",
      detail: `A group survives only when ${describeExpr(core.having)} is true. This runs after grouping, unlike WHERE which runs before.`,
      sql: describeExpr(core.having),
    });
  }

  if (core.windows.length > 0) {
    cards.push({
      scope: label, clause: "WINDOW", title: "Names reusable window definitions",
      detail: core.windows.map((w) => `${w.name} partitions by ${w.partitionBy.map(describeExpr).join(", ") || "the whole result"}`).join("; ") + ".",
      sql: core.windows.map((w) => w.name).join(", "),
    });
  }

  const windowCalls: Expr[] = [];
  for (const item of core.items) {
    walkExpr(item.expr, (e) => {
      if (e.kind === "window") windowCalls.push(e);
    });
  }
  if (windowCalls.length > 0) {
    const lines = windowCalls.map((w) => {
      if (w.kind !== "window") return "";
      const partition = w.partitionBy.length > 0
        ? `within each ${w.partitionBy.map(describeExpr).join(", ")} group`
        : "across the whole result";
      const order = w.orderBy.length > 0
        ? `, ordered by ${w.orderBy.map(renderOrderItem).join(", ")}`
        : "";
      const frame = w.frame ? `, frame ${w.frame.toLowerCase()}` : "";
      return `${describeExpr(w.call)} computed ${partition}${order}${frame}, without collapsing rows`;
    });
    cards.push({
      scope: label, clause: "WINDOW FUNCTIONS", title: "Calculates across related rows",
      detail: lines.join("; ") + ".",
      sql: windowCalls.map(describeExpr).join(", "),
    });
  }

  if (query.setOp) {
    cards.push({
      scope: label, clause: query.setOp.op.toUpperCase(),
      title: query.setOp.all ? "Stacks both result sets" : "Combines result sets and removes duplicates",
      detail: query.setOp.all
        ? "Rows from both branches are kept, including duplicates, and both branches must return the same number of columns."
        : "Duplicate rows across the combined result collapse into one, which costs a sort or hash pass. Both branches must return the same number of columns.",
      sql: query.setOp.op.toUpperCase() + (query.setOp.all ? " ALL" : ""),
    });
  }

  if (query.orderBy.length > 0) {
    cards.push({
      scope: label, clause: "ORDER BY", title: "Sorts the result",
      detail: `Rows are ordered by ${query.orderBy.map(renderOrderItem).join(", ")}. Sorting happens after filtering and grouping.`,
      sql: query.orderBy.map(renderOrderItem).join(", "),
    });
  }

  if (query.limit !== null || query.limitAll || query.offset !== null) {
    const bits: string[] = [];
    if (query.limitAll) bits.push("LIMIT ALL keeps every row");
    else if (query.limit !== null && query.limit >= 0) bits.push(`at most ${query.limit} row${query.limit === 1 ? "" : "s"} come back`);
    else if (query.limit !== null) bits.push("the row cap is bound at run time");
    if (query.offset !== null && query.offset > 0) bits.push(`the first ${query.offset} rows are skipped`);
    cards.push({
      scope: label, clause: "LIMIT", title: "Caps the result size",
      detail: bits.join(", and ") + (query.orderBy.length === 0 && query.limit !== null && !query.limitAll
        ? ". With no ORDER BY, which rows make the cut is up to the engine."
        : "."),
      sql: [
        query.limitAll ? "LIMIT ALL" : query.limit !== null ? `LIMIT ${query.limit < 0 ? "?" : query.limit}` : "",
        query.offset !== null ? `OFFSET ${query.offset}` : "",
      ].filter(Boolean).join(" "),
    });
  }
}

function plainSummary(query: Query, scopes: CoreScope[]): string {
  const main = scopes.find((s) => s.depth === 0) ?? scopes[0];
  const core = main.core;
  const sentences: string[] = [];

  if (query.ctes.length > 0) {
    sentences.push(
      `First it prepares ${query.ctes.map((c) => c.name).join(", ")} as named intermediate result${query.ctes.length === 1 ? "" : "s"}.`,
    );
  }
  if (core.from) {
    const names = scopeRefs(core).map((ref) =>
      ref.kind === "subquery" ? `subquery ${ref.alias}` : (ref.name as string));
    sentences.push(names.length === 1
      ? `It reads rows from ${names[0]}.`
      : `It reads rows from ${names.join(", ")} combined with ${core.from.joins.length} join${core.from.joins.length === 1 ? "" : "s"}.`);
  } else {
    sentences.push("It computes a result without reading a table.");
  }
  if (core.where) {
    sentences.push(`Only rows where ${renderExpr(core.where)} survive.`);
  }
  if (core.groupBy.some(isGrouping)) {
    sentences.push(groupingSummary(core));
  } else if (core.groupBy.length > 0) {
    sentences.push(`Surviving rows are grouped by ${renderGroupBy(core.groupBy)}, one result row per group.`);
  } else if (coreHasAggregate(core)) {
    sentences.push("All surviving rows collapse into a single aggregate row.");
  }
  if (core.having) {
    sentences.push(`Groups are then kept only where ${renderExpr(core.having)}.`);
  }
  const outputs = core.items.map((i) => i.alias ?? renderExpr(i.expr));
  sentences.push(`Each result row carries ${outputs.join(", ")}${core.distinct ? ", with duplicate rows removed" : ""}.`);
  if (query.setOp) {
    sentences.push(`That result is combined with a second branch using ${query.setOp.op.toUpperCase()}${query.setOp.all ? " ALL" : ""}.`);
  }
  if (query.orderBy.length > 0) {
    sentences.push(`Rows come back ordered by ${query.orderBy.map(renderOrderItem).join(", ")}.`);
  }
  if (query.limit !== null && query.limit >= 0) {
    sentences.push(`At most ${query.limit} row${query.limit === 1 ? "" : "s"} ${query.limit === 1 ? "is" : "are"} returned${query.offset ? ` after skipping ${query.offset}` : ""}.`);
  } else if (query.limit === null && !query.limitAll && (query.setOp ||
      !core.groupBy.length || !core.groupBy.every((item) =>
        isGrouping(item) && item.groups.every((keys) => keys.length === 0)))) {
    sentences.push("Nothing caps how many rows come back.");
  }
  return sentences.join(" ");
}

export function explainQuery(query: Query, schema: Schema | null): Explanation {
  const scopes = collectScopes(query, schema);
  const clauses: ClauseCard[] = [];
  for (const scope of scopes) explainScope(scope, clauses);

  const tables = new Set<string>();
  let joinCount = 0;
  let hasAggregate = false;
  let hasWindow = false;
  for (const scope of scopes) {
    for (const ref of scopeRefs(scope.core)) {
      if (ref.kind === "table" && ref.name && !scope.cteNames.has(ref.name.split(".").pop()?.toLowerCase() ?? "")) {
        tables.add(ref.name);
      }
    }
    joinCount += scope.core.from?.joins.length ?? 0;
    hasAggregate = hasAggregate || coreHasAggregate(scope.core);
    hasWindow = hasWindow || coreHasWindow(scope.core);
  }

  return {
    summary: plainSummary(query, scopes),
    clauses,
    tables: [...tables].sort(),
    outputColumns: query.core.items.map((i) => i.alias ?? renderExpr(i.expr)),
    hasAggregate,
    hasWindow,
    hasSubquery: scopes.length > 1 + query.ctes.length || scopes.some((s) => s.label.includes("subquery")),
    joinCount,
  };
}
