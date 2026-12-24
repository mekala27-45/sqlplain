// Scope resolution shared by explanation, risk checks, and rewrites.
// Each select core gets a scope: the aliases it can reference, what each
// alias points at (a schema table, a common table expression, or a
// subquery), and the columns that alias exposes when they are known.

import type { Expr, Query, SelectCore, TableRef } from "./ast.ts";
import { groupExpressions, outputColumns, scopeRefs, tableAlias } from "./ast.ts";
import type { ColumnInfo, Schema, TableInfo } from "./schema.ts";

export interface AliasInfo {
  alias: string;
  tableName: string | null;
  kind: "table" | "cte" | "subquery";
  // Known output columns, lowercased. Null when the shape is unknown,
  // for example a star projection inside a subquery.
  columns: Map<string, ColumnInfo | null> | null;
  table: TableInfo | null;
}

export interface CoreScope {
  label: string;
  query: Query;
  core: SelectCore;
  aliases: Map<string, AliasInfo>;
  cteNames: Set<string>;
  outerAliases: Set<string>;
  depth: number;
}

function baseTableName(ref: TableRef): string | null {
  if (ref.kind !== "table" || !ref.name) return null;
  const parts = ref.name.split(".");
  return parts[parts.length - 1].toLowerCase();
}

function columnsFromNames(names: (string | null)[]): Map<string, ColumnInfo | null> | null {
  if (names.some((n) => n === null)) return null;
  const map = new Map<string, ColumnInfo | null>();
  for (const name of names) map.set((name as string).toLowerCase(), null);
  return map;
}

// Collect every select core in the query with its scope, outermost first.
// Common table expressions are visible to the main query and to later
// common table expressions, matching how engines resolve them.
export function collectScopes(query: Query, schema: Schema | null): CoreScope[] {
  const scopes: CoreScope[] = [];

  const visit = (
    q: Query,
    label: string,
    visibleCtes: Map<string, (string | null)[]>,
    outerAliases: Set<string>,
    depth: number,
  ): void => {
    const ctesHere = new Map(visibleCtes);
    for (const cte of q.ctes) {
      // A recursive common table expression references itself, so its
      // declared columns are in scope inside its own definition.
      if (q.recursive && cte.columns) {
        ctesHere.set(cte.name.toLowerCase(), cte.columns);
      }
      visit(cte.query, `CTE ${cte.name}`, ctesHere, outerAliases, depth + 1);
      const cols = cte.columns ?? outputColumns(cte.query);
      ctesHere.set(cte.name.toLowerCase(), cols);
    }

    const aliases = new Map<string, AliasInfo>();
    for (const ref of scopeRefs(q.core)) {
      const alias = tableAlias(ref);
      if (ref.kind === "subquery" && ref.query) {
        aliases.set(alias, {
          alias, tableName: null, kind: "subquery",
          columns: columnsFromNames(outputColumns(ref.query)), table: null,
        });
      } else {
        const tableName = baseTableName(ref);
        const cteCols = tableName ? ctesHere.get(tableName) : undefined;
        if (cteCols) {
          aliases.set(alias, {
            alias, tableName, kind: "cte",
            columns: columnsFromNames(cteCols), table: null,
          });
        } else {
          const table = schema && tableName ? schema.tables.get(tableName) ?? null : null;
          aliases.set(alias, {
            alias, tableName, kind: "table",
            columns: table
              ? new Map([...table.columns.entries()].map(([k, v]) => [k, v as ColumnInfo | null]))
              : null,
            table,
          });
        }
      }
    }

    const scope: CoreScope = {
      label, query: q, core: q.core, aliases,
      cteNames: new Set(ctesHere.keys()), outerAliases, depth,
    };
    scopes.push(scope);

    const innerOuter = new Set([...outerAliases, ...aliases.keys()]);
    // Subqueries in FROM, then expression subqueries, then set branches.
    for (const ref of scopeRefs(q.core)) {
      if (ref.kind === "subquery" && ref.query) {
        visit(ref.query, `Subquery ${ref.alias ?? ""}`.trim(), ctesHere, innerOuter, depth + 1);
      }
    }
    for (const sub of expressionSubqueries(q.core)) {
      visit(sub.query, sub.label, ctesHere, innerOuter, depth + 1);
    }
    if (q.setOp) {
      visit(q.setOp.right, `${q.setOp.op.toUpperCase()} branch`, ctesHere, outerAliases, depth);
    }
  };

  visit(query, "Main query", new Map(), new Set(), 0);
  return scopes;
}

export function expressionSubqueries(core: SelectCore): { query: Query; label: string }[] {
  const out: { query: Query; label: string }[] = [];
  const scan = (expr: Expr | null, where: string): void => {
    if (!expr) return;
    const walk = (e: Expr): void => {
      if (e.kind === "inSubquery") out.push({ query: e.query, label: `IN subquery in ${where}` });
      if (e.kind === "exists") out.push({ query: e.query, label: `EXISTS subquery in ${where}` });
      if (e.kind === "scalarSubquery") out.push({ query: e.query, label: `Scalar subquery in ${where}` });
      // Recurse through compound expressions but not into subqueries.
      const children: Expr[] = [];
      if (e.kind === "binary") children.push(e.left, e.right);
      if (e.kind === "unary" || e.kind === "isNull" || e.kind === "isBool" || e.kind === "cast" || e.kind === "extract") children.push(e.expr);
      if (e.kind === "between") children.push(e.expr, e.low, e.high);
      if (e.kind === "inList" || e.kind === "inSubquery") children.push(e.expr);
      if (e.kind === "function") children.push(...e.args);
      if (e.kind === "window") children.push(e.call, ...e.partitionBy, ...e.orderBy.map((o) => o.expr));
      if (e.kind === "case") {
        if (e.operand) children.push(e.operand);
        for (const w of e.whens) children.push(w.when, w.then);
        if (e.elseExpr) children.push(e.elseExpr);
      }
      for (const child of children) walk(child);
    };
    walk(expr);
  };
  for (const item of core.items) scan(item.expr, "SELECT");
  if (core.from) {
    for (const join of core.from.joins) scan(join.on, "JOIN ON");
  }
  scan(core.where, "WHERE");
  for (const g of groupExpressions(core.groupBy)) scan(g, "GROUP BY");
  scan(core.having, "HAVING");
  return out;
}

export interface ResolvedColumn {
  alias: string;
  info: AliasInfo;
  column: ColumnInfo | null;
}

export type Resolution =
  | { status: "resolved"; matches: ResolvedColumn[] }
  | { status: "ambiguous"; matches: ResolvedColumn[] }
  | { status: "unknown"; matches: [] }
  | { status: "unverifiable"; matches: ResolvedColumn[] };

// Resolve one column reference inside a scope. Unverifiable means the
// shape of some table in scope is unknown, so absence proves nothing.
export function resolveColumn(
  scope: CoreScope,
  table: string | null,
  name: string,
): Resolution {
  const colName = name.toLowerCase();
  if (table) {
    const alias = table.toLowerCase();
    const info = scope.aliases.get(alias)
      ?? [...scope.aliases.values()].find((a) => a.tableName === alias);
    if (!info) {
      // A qualified reference to an outer alias is a correlated
      // reference. It resolves outside this scope, so it is not an
      // unknown column here.
      if (scope.outerAliases.has(alias)) return { status: "unverifiable", matches: [] };
      return { status: "unknown", matches: [] };
    }
    if (info.columns === null) {
      return { status: "unverifiable", matches: [{ alias: info.alias, info, column: null }] };
    }
    if (!info.columns.has(colName)) return { status: "unknown", matches: [] };
    return {
      status: "resolved",
      matches: [{ alias: info.alias, info, column: info.columns.get(colName) ?? null }],
    };
  }
  const matches: ResolvedColumn[] = [];
  let anyUnknownShape = false;
  for (const info of scope.aliases.values()) {
    if (info.columns === null) {
      anyUnknownShape = true;
      continue;
    }
    if (info.columns.has(colName)) {
      matches.push({ alias: info.alias, info, column: info.columns.get(colName) ?? null });
    }
  }
  if (matches.length > 1) return { status: "ambiguous", matches };
  if (matches.length === 1) return { status: "resolved", matches };
  if (anyUnknownShape || scope.aliases.size === 0) return { status: "unverifiable", matches: [] };
  return { status: "unknown", matches: [] };
}
