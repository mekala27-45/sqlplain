// Abstract syntax tree for the SELECT subset sqlplain understands, plus a
// canonical SQL renderer. The renderer is what makes safe rewrites honest:
// a rewrite is applied to the tree and rendered back, never patched into
// the original text with string surgery.

export interface Span {
  start: number;
  end: number;
  line: number;
  column: number;
}

export type LiteralValue = string | number | boolean | null;

export type Expr =
  | { kind: "column"; table: string | null; name: string; span?: Span }
  | { kind: "star"; table: string | null; span?: Span }
  | { kind: "literal"; value: LiteralValue; raw: string; span?: Span }
  | { kind: "parameter"; raw: string; span?: Span }
  | { kind: "binary"; op: string; left: Expr; right: Expr; span?: Span }
  | { kind: "unary"; op: string; expr: Expr; span?: Span }
  | { kind: "isNull"; expr: Expr; negated: boolean; span?: Span }
  | { kind: "isBool"; expr: Expr; value: boolean; negated: boolean; span?: Span }
  | { kind: "between"; expr: Expr; low: Expr; high: Expr; negated: boolean; span?: Span }
  | { kind: "inList"; expr: Expr; items: Expr[]; negated: boolean; span?: Span }
  | { kind: "inSubquery"; expr: Expr; query: Query; negated: boolean; span?: Span }
  | { kind: "exists"; query: Query; span?: Span }
  | { kind: "scalarSubquery"; query: Query; span?: Span }
  | { kind: "case"; operand: Expr | null; whens: { when: Expr; then: Expr }[]; elseExpr: Expr | null; span?: Span }
  | { kind: "cast"; expr: Expr; typeName: string; span?: Span }
  | { kind: "function"; name: string; args: Expr[]; distinct: boolean; star: boolean; span?: Span }
  | { kind: "window"; call: Expr; partitionBy: Expr[]; orderBy: OrderItem[]; frame: string | null; span?: Span }
  | { kind: "extract"; field: string; expr: Expr; span?: Span };

export interface OrderItem {
  expr: Expr;
  direction: "asc" | "desc" | null;
  nulls: "first" | "last" | null;
}

export interface SelectItem {
  // Full source range of the expression, excluding any alias.
  span?: Span;
  expr: Expr;
  alias: string | null;
}

export type JoinType = "inner" | "left" | "right" | "full" | "cross" | "comma";

export interface TableRef {
  kind: "table" | "subquery";
  name: string | null;
  alias: string | null;
  query: Query | null;
  span?: Span;
}

export interface JoinClause {
  type: JoinType;
  table: TableRef;
  on: Expr | null;
  using: string[] | null;
}

export interface FromClause {
  base: TableRef;
  joins: JoinClause[];
}

export interface WindowDef {
  name: string;
  partitionBy: Expr[];
  orderBy: OrderItem[];
  frame: string | null;
}

// One ROLLUP or CUBE unit may contain several expressions that disappear together.
// GROUPING SETS alternatives retain order, repetitions and the empty set.
export type Grouping = { kind: "rollup" | "cube" | "groupingSets"; groups: Expr[][] };
export type GroupItem = Expr | Grouping;

export function isGrouping(item: GroupItem): item is Grouping {
  return item.kind === "rollup" || item.kind === "cube" || item.kind === "groupingSets";
}

export function groupExpressions(items: GroupItem[]): Expr[] {
  return items.flatMap((item) => isGrouping(item) ? item.groups.flat() : [item]);
}

export function renderGroupBy(items: GroupItem[]): string {
  return items.map((item) => {
    if (!isGrouping(item)) return renderExpr(item);
    const units = item.groups.map((keys) => {
      const sql = keys.map((key) => renderExpr(key)).join(", ");
      return item.kind !== "groupingSets" && keys.length === 1 ? sql : `(${sql})`;
    });
    return `${item.kind === "groupingSets" ? "GROUPING SETS" : item.kind.toUpperCase()} (${units.join(", ")})`;
  }).join(", ");
}

export interface SelectCore {
  distinct: boolean;
  items: SelectItem[];
  from: FromClause | null;
  where: Expr | null;
  groupBy: GroupItem[];
  having: Expr | null;
  windows: WindowDef[];
}

export interface Cte {
  name: string;
  columns: string[] | null;
  query: Query;
}

export interface Query {
  ctes: Cte[];
  recursive: boolean;
  core: SelectCore;
  setOp: { op: "union" | "intersect" | "except"; all: boolean; right: Query } | null;
  orderBy: OrderItem[];
  limit: number | null;
  limitAll: boolean;
  offset: number | null;
}

export const AGGREGATES = new Set([
  "count", "sum", "avg", "min", "max", "string_agg", "array_agg",
  "bool_and", "bool_or", "every", "stddev", "stddev_pop", "stddev_samp",
  "variance", "var_pop", "var_samp", "json_agg", "jsonb_agg",
  "approx_count_distinct", "count_if", "sum_if", "median", "percentile_cont",
  "percentile_disc", "mode", "corr", "covar_pop", "covar_samp",
]);

export const WINDOW_FUNCTIONS = new Set([
  "row_number", "rank", "dense_rank", "percent_rank", "cume_dist",
  "ntile", "lag", "lead", "first_value", "last_value", "nth_value",
]);

export function isAggregateCall(expr: Expr): boolean {
  return expr.kind === "function" && AGGREGATES.has(expr.name.toLowerCase());
}

export function isWindowCall(expr: Expr): boolean {
  return expr.kind === "window";
}

// Walk an expression without descending into subqueries. Subqueries get
// their own scope, so callers that care handle them separately.
export function walkExpr(expr: Expr, visit: (e: Expr) => void | "skip"): void {
  if (visit(expr) === "skip") return;
  switch (expr.kind) {
    case "binary":
      walkExpr(expr.left, visit);
      walkExpr(expr.right, visit);
      break;
    case "unary":
    case "isNull":
    case "isBool":
    case "cast":
    case "extract":
      walkExpr(expr.expr, visit);
      break;
    case "between":
      walkExpr(expr.expr, visit);
      walkExpr(expr.low, visit);
      walkExpr(expr.high, visit);
      break;
    case "inList":
      walkExpr(expr.expr, visit);
      for (const item of expr.items) walkExpr(item, visit);
      break;
    case "inSubquery":
      walkExpr(expr.expr, visit);
      break;
    case "case":
      if (expr.operand) walkExpr(expr.operand, visit);
      for (const w of expr.whens) {
        walkExpr(w.when, visit);
        walkExpr(w.then, visit);
      }
      if (expr.elseExpr) walkExpr(expr.elseExpr, visit);
      break;
    case "function":
      for (const arg of expr.args) walkExpr(arg, visit);
      break;
    case "window":
      walkExpr(expr.call, visit);
      for (const e of expr.partitionBy) walkExpr(e, visit);
      for (const o of expr.orderBy) walkExpr(o.expr, visit);
      break;
    default:
      break;
  }
}

export function exprContains(expr: Expr, pred: (e: Expr) => boolean): boolean {
  let found = false;
  walkExpr(expr, (e) => {
    if (pred(e)) found = true;
  });
  return found;
}

export function columnRefs(expr: Expr): Extract<Expr, { kind: "column" }>[] {
  const out: Extract<Expr, { kind: "column" }>[] = [];
  walkExpr(expr, (e) => {
    if (e.kind === "column") out.push(e);
  });
  return out;
}

// Split a predicate into top level AND conjuncts.
export function conjuncts(expr: Expr | null): Expr[] {
  if (!expr) return [];
  if (expr.kind === "binary" && expr.op === "AND") {
    return [...conjuncts(expr.left), ...conjuncts(expr.right)];
  }
  return [expr];
}

export function joinConjuncts(items: Expr[]): Expr | null {
  if (items.length === 0) return null;
  return items.reduce((acc, e) => ({ kind: "binary", op: "AND", left: acc, right: e } as Expr));
}

const PRECEDENCE: Record<string, number> = {
  OR: 1, AND: 2,
  "=": 4, "<>": 4, "!=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  LIKE: 4, ILIKE: 4, "NOT LIKE": 4, "NOT ILIKE": 4,
  "||": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7,
};

function quoteLiteral(value: LiteralValue): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return String(value);
  return "'" + value.replace(/'/g, "''") + "'";
}

export function renderExpr(expr: Expr, parentPrec = 0): string {
  // Comparisons cannot be chained in this grammar. Keep parentheses
  // when a predicate is itself an operand, e.g. 10 + (x IN (1, 2)).
  const predicate = (sql: string): string => parentPrec >= 4 ? `(${sql})` : sql;
  switch (expr.kind) {
    case "column":
      return expr.table ? `${expr.table}.${expr.name}` : expr.name;
    case "star":
      return expr.table ? `${expr.table}.*` : "*";
    case "literal":
      return quoteLiteral(expr.value);
    case "parameter":
      return expr.raw;
    case "unary": {
      if (expr.op === "NOT") return predicate(`NOT (${renderExpr(expr.expr)})`);
      // Two adjacent minus signs would start a line comment.
      if (expr.expr.kind === "unary") return `${expr.op}(${renderExpr(expr.expr)})`;
      return `${expr.op}${renderExpr(expr.expr, 8)}`;
    }
    case "binary": {
      const prec = PRECEDENCE[expr.op] ?? 4;
      const text = `${renderExpr(expr.left, prec)} ${expr.op} ${renderExpr(expr.right, prec + 1)}`;
      if (prec === 4) return predicate(text);
      return prec < parentPrec ? `(${text})` : text;
    }
    case "isNull":
      return predicate(`${renderExpr(expr.expr, 4)} IS ${expr.negated ? "NOT " : ""}NULL`);
    case "isBool":
      return predicate(`${renderExpr(expr.expr, 4)} IS ${expr.negated ? "NOT " : ""}${expr.value ? "TRUE" : "FALSE"}`);
    case "between":
      return predicate(`${renderExpr(expr.expr, 4)} ${expr.negated ? "NOT " : ""}BETWEEN ${renderExpr(expr.low, 5)} AND ${renderExpr(expr.high, 5)}`);
    case "inList":
      return predicate(`${renderExpr(expr.expr, 4)} ${expr.negated ? "NOT " : ""}IN (${expr.items.map((i) => renderExpr(i)).join(", ")})`);
    case "inSubquery":
      return predicate(`${renderExpr(expr.expr, 4)} ${expr.negated ? "NOT " : ""}IN (${renderQuery(expr.query)})`);
    case "exists":
      return `EXISTS (${renderQuery(expr.query)})`;
    case "scalarSubquery":
      return `(${renderQuery(expr.query)})`;
    case "case": {
      const head = expr.operand ? `CASE ${renderExpr(expr.operand)}` : "CASE";
      const whens = expr.whens.map((w) => `WHEN ${renderExpr(w.when)} THEN ${renderExpr(w.then)}`).join(" ");
      const els = expr.elseExpr ? ` ELSE ${renderExpr(expr.elseExpr)}` : "";
      return `${head} ${whens}${els} END`;
    }
    case "cast":
      return `CAST(${renderExpr(expr.expr)} AS ${expr.typeName})`;
    case "extract":
      return `EXTRACT(${expr.field} FROM ${renderExpr(expr.expr)})`;
    case "function": {
      const inner = expr.star ? "*" : expr.args.map((a) => renderExpr(a)).join(", ");
      const distinct = expr.distinct ? "DISTINCT " : "";
      return `${expr.name}(${distinct}${inner})`;
    }
    case "window": {
      if (expr.frame?.startsWith("WINDOW ")) {
        return `${renderExpr(expr.call)} OVER ${expr.frame.slice("WINDOW ".length)}`;
      }
      const parts: string[] = [];
      if (expr.partitionBy.length > 0) {
        parts.push("PARTITION BY " + expr.partitionBy.map((e) => renderExpr(e)).join(", "));
      }
      if (expr.orderBy.length > 0) {
        parts.push("ORDER BY " + expr.orderBy.map(renderOrderItem).join(", "));
      }
      if (expr.frame) parts.push(expr.frame);
      return `${renderExpr(expr.call)} OVER (${parts.join(" ")})`;
    }
  }
}

export function renderOrderItem(item: OrderItem): string {
  let text = renderExpr(item.expr);
  if (item.direction) text += " " + item.direction.toUpperCase();
  if (item.nulls) text += " NULLS " + item.nulls.toUpperCase();
  return text;
}

function renderTableRef(ref: TableRef): string {
  if (ref.kind === "subquery") {
    return `(${renderQuery(ref.query as Query)})${ref.alias ? " AS " + ref.alias : ""}`;
  }
  return `${ref.name}${ref.alias && ref.alias !== ref.name ? " AS " + ref.alias : ""}`;
}

const JOIN_WORDS: Record<JoinType, string> = {
  inner: "INNER JOIN", left: "LEFT JOIN", right: "RIGHT JOIN",
  full: "FULL JOIN", cross: "CROSS JOIN", comma: ",",
};

export function renderQuery(query: Query): string {
  const parts: string[] = [];
  if (query.ctes.length > 0) {
    const ctes = query.ctes.map((c) => {
      const cols = c.columns ? ` (${c.columns.join(", ")})` : "";
      return `${c.name}${cols} AS (${renderQuery(c.query)})`;
    });
    parts.push(`WITH ${query.recursive ? "RECURSIVE " : ""}${ctes.join(", ")}`);
  }
  const core = query.core;
  const items = core.items
    .map((i) => renderExpr(i.expr) + (i.alias ? ` AS ${i.alias}` : ""))
    .join(", ");
  parts.push(`SELECT ${core.distinct ? "DISTINCT " : ""}${items}`);
  if (core.from) {
    let from = "FROM " + renderTableRef(core.from.base);
    for (const join of core.from.joins) {
      if (join.type === "comma") {
        from += ", " + renderTableRef(join.table);
      } else {
        from += ` ${JOIN_WORDS[join.type]} ${renderTableRef(join.table)}`;
        if (join.on) from += ` ON ${renderExpr(join.on)}`;
        if (join.using) from += ` USING (${join.using.join(", ")})`;
      }
    }
    parts.push(from);
  }
  if (core.where) parts.push("WHERE " + renderExpr(core.where));
  if (core.groupBy.length > 0) {
    parts.push("GROUP BY " + renderGroupBy(core.groupBy));
  }
  if (core.having) parts.push("HAVING " + renderExpr(core.having));
  if (core.windows.length > 0) {
    const wins = core.windows.map((w) => {
      const inner: string[] = [];
      if (w.partitionBy.length > 0) inner.push("PARTITION BY " + w.partitionBy.map((e) => renderExpr(e)).join(", "));
      if (w.orderBy.length > 0) inner.push("ORDER BY " + w.orderBy.map(renderOrderItem).join(", "));
      if (w.frame) inner.push(w.frame);
      return `${w.name} AS (${inner.join(" ")})`;
    });
    parts.push("WINDOW " + wins.join(", "));
  }
  if (query.setOp) {
    parts.push(`${query.setOp.op.toUpperCase()}${query.setOp.all ? " ALL" : ""} ${renderQuery(query.setOp.right)}`);
  }
  if (query.orderBy.length > 0) {
    parts.push("ORDER BY " + query.orderBy.map(renderOrderItem).join(", "));
  }
  if (query.limitAll) parts.push("LIMIT ALL");
  else if (query.limit !== null) parts.push(`LIMIT ${query.limit}`);
  if (query.offset !== null) parts.push(`OFFSET ${query.offset}`);
  return parts.join(" ");
}

// Output column names of a query, used for CTE and subquery scopes.
// Star items have unknown names and return null entries.
export function outputColumns(query: Query): (string | null)[] {
  return query.core.items.map((item) => {
    if (item.alias) return item.alias;
    if (item.expr.kind === "column") return item.expr.name;
    if (item.expr.kind === "function") return item.expr.name.toLowerCase();
    return null;
  });
}

export function tableAlias(ref: TableRef): string {
  return (ref.alias ?? ref.name ?? "").toLowerCase();
}

export function scopeRefs(core: SelectCore): TableRef[] {
  if (!core.from) return [];
  return [core.from.base, ...core.from.joins.map((j) => j.table)];
}
