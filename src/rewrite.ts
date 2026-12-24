// Structural edits run on a cloned tree. Changes that depend on
// intent, dialect or SQL details lost during parsing stay advisory.

import type { Expr, Query, SelectCore } from "./ast.ts";
import {
  conjuncts, isGrouping, joinConjuncts, renderExpr, renderQuery, tableAlias,
} from "./ast.ts";
import { coreHasAggregate } from "./explain.ts";
import type { Risk } from "./risks.ts";
import { collectScopes } from "./scope.ts";
import type { Schema } from "./schema.ts";
import { tokenize } from "./tokenizer.ts";

export interface Suggestion {
  id: string;
  title: string;
  rationale: string;
  safe: boolean;
  applied: boolean;
  before: string;
  after: string;
}

export interface RewriteResult {
  suggestions: Suggestion[];
  rewrittenSql: string | null;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sameColumn(a: Expr, b: Expr): boolean {
  return a.kind === "column" && b.kind === "column" && a.name === b.name && a.table === b.table;
}

function isPredicate(expr: Expr): boolean {
  return (expr.kind === "binary" && ["=", "<>", "<", ">", "<=", ">="].includes(expr.op))
    || expr.kind === "isNull" || expr.kind === "isBool"
    || expr.kind === "between" || expr.kind === "inList"
    || (expr.kind === "literal" && typeof expr.value === "boolean");
}

function matchingLiterals(a: Expr, b: Expr): boolean {
  return a.kind === "literal" && b.kind === "literal" && a.value !== null
    && b.value !== null && typeof a.value === typeof b.value;
}

// Transform one expression tree, recording each safe change once per
// rule so the suggestion list stays readable on wide predicates.
function transformExpr(
  expr: Expr,
  record: (s: Suggestion) => void,
): Expr {
  const recurse = (e: Expr): Expr => transformExpr(e, record);

  switch (expr.kind) {
    case "binary": {
      if (expr.op === "AND") {
        const parts = conjuncts(expr).map(recurse);
        // TRUE AND 7 can evaluate to 1. Dropping TRUE would return 7.
        const onlyPredicates = parts.every(isPredicate);
        const kept = parts.filter((p) => {
          if (!onlyPredicates) return true;
          const isTrue = (p.kind === "literal" && p.value === true)
            || (p.kind === "binary" && p.op === "=" && p.left.kind === "literal"
              && p.right.kind === "literal" && p.left.value === 1 && p.right.value === 1);
          if (isTrue) {
            record({
              id: "drop-true-conjunct", title: "Drop the always true condition",
              rationale: "AND TRUE never changes which rows survive, and it often marks a join predicate that was deleted.",
              safe: true, applied: true, before: renderExpr(expr),
              after: renderExpr(joinConjuncts(parts.filter((x) => x !== p)) ?? p),
            });
          }
          return !isTrue;
        });
        // Range pair on one column becomes BETWEEN, which is inclusive
        // on both ends exactly like the pair it replaces.
        for (let i = 0; i < kept.length; i += 1) {
          for (let j = 0; j < kept.length; j += 1) {
            if (i === j) continue;
            const a = kept[i];
            const b = kept[j];
            if (a.kind === "binary" && b.kind === "binary"
              && a.op === ">=" && b.op === "<="
              && matchingLiterals(a.right, b.right)
              && sameColumn(a.left, b.left)) {
              const between: Expr = {
                kind: "between", expr: a.left, low: a.right, high: b.right, negated: false,
              };
              record({
                id: "range-to-between", title: "Write the range as BETWEEN",
                rationale: "BETWEEN is inclusive on both ends, matching the >= and <= pair exactly.",
                safe: true, applied: true,
                before: `${renderExpr(a)} AND ${renderExpr(b)}`,
                after: renderExpr(between),
              });
              const rest = kept.filter((_, idx) => idx !== i && idx !== j);
              return transformExpr(joinConjuncts([...rest, between]) as Expr, record);
            }
          }
        }
        return joinConjuncts(kept) ?? { kind: "literal", value: true, raw: "TRUE" };
      }
      if (expr.op === "OR") {
        // Equality chain on one column becomes an IN list.
        const flatten = (e: Expr): Expr[] =>
          e.kind === "binary" && e.op === "OR" ? [...flatten(e.left), ...flatten(e.right)] : [e];
        const parts = flatten(expr).map(recurse);
        const first = parts[0];
        if (parts.length >= 2 && first.kind === "binary" && first.op === "="
          && parts.every((p) => p.kind === "binary" && p.op === "=" && sameColumn(p.left, first.left)
            && matchingLiterals(first.right, p.right))) {
          const inList: Expr = {
            kind: "inList", expr: first.left, negated: false,
            items: parts.map((p) => (p as Extract<Expr, { kind: "binary" }>).right),
          };
          record({
            id: "or-to-in", title: "Collapse the OR chain into IN",
            rationale: "Equality against any of the same values is exactly IN, and the list form is easier to extend and review.",
            safe: true, applied: true, before: renderExpr(expr), after: renderExpr(inList),
          });
          return inList;
        }
        return { ...expr, left: recurse(expr.left), right: recurse(expr.right) };
      }
      if (expr.op === "=" || expr.op === "<>") {
        const nullSide = expr.left.kind === "literal" && expr.left.value === null
          ? expr.right
          : expr.right.kind === "literal" && expr.right.value === null
            ? expr.left
            : null;
        if (nullSide) {
          const fixed: Expr = {
            kind: "isNull", expr: nullSide, negated: expr.op === "<>",
          };
          record({
            id: "null-comparison-fix", title: "Compare to NULL with IS",
            rationale: "Ordinary comparisons to NULL yield unknown. Use an IS test only if changing the rows selected is intended.",
            safe: false, applied: false, before: renderExpr(expr), after: renderExpr(fixed),
          });
          return expr;
        }
      }
      return { ...expr, left: recurse(expr.left), right: recurse(expr.right) };
    }
    case "unary": {
      if (expr.op === "NOT" && expr.expr.kind === "unary" && expr.expr.op === "NOT"
        && expr.expr.expr.kind === "binary"
        && ["=", "<>", "<", ">", "<=", ">=", "AND", "OR"].includes(expr.expr.expr.op)) {
        const inner = recurse(expr.expr.expr);
        record({
          id: "double-negation", title: "Remove the double negation",
          rationale: "NOT NOT keeps the same truth value, including unknown, so one layer is pure noise.",
          safe: true, applied: true, before: renderExpr(expr), after: renderExpr(inner),
        });
        return inner;
      }
      return { ...expr, expr: recurse(expr.expr) };
    }
    case "function": {
      const args = expr.args.map(recurse);
      const name = expr.name.toLowerCase();
      if ((name === "lower" || name === "upper" || name === "trim")
        && args.length === 1 && args[0].kind === "literal"
        && typeof args[0].value === "string") {
        const raw = args[0].value;
        const folded = name === "lower" ? raw.toLowerCase()
          : name === "upper" ? raw.toUpperCase() : raw.trim();
        const literal: Expr = { kind: "literal", value: folded, raw: `'${folded}'` };
        record({
          id: "fold-literal-function", title: `Fold ${name}(...) on a literal`,
          rationale: "Check the database collation and whitespace rules before replacing a function with a literal.",
          safe: false, applied: false, before: renderExpr(expr), after: renderExpr(literal),
        });
      }
      return { ...expr, args };
    }
    case "cast": {
      const inner = recurse(expr.expr);
      if (inner.kind === "literal" && typeof inner.value === "string"
        && /^(int|integer|bigint|smallint|decimal|numeric|float|double|real)/i.test(expr.typeName)
        && inner.value.trim() !== "" && Number.isFinite(Number(inner.value))) {
        const literal: Expr = { kind: "literal", value: Number(inner.value), raw: inner.value };
        record({
          id: "fold-literal-cast", title: "Fold the cast on a numeric literal",
          rationale: "Numeric casts can change precision, range and result type. Check the target dialect before changing this expression.",
          safe: false, applied: false, before: renderExpr(expr), after: renderExpr(literal),
        });
      }
      return { ...expr, expr: inner };
    }
    case "between":
      return { ...expr, expr: recurse(expr.expr), low: recurse(expr.low), high: recurse(expr.high) };
    case "inList":
      return { ...expr, expr: recurse(expr.expr), items: expr.items.map(recurse) };
    case "inSubquery":
      return { ...expr, expr: recurse(expr.expr), query: transformQuery(expr.query, record) };
    case "exists":
      return { ...expr, query: transformQuery(expr.query, record) };
    case "scalarSubquery":
      return { ...expr, query: transformQuery(expr.query, record) };
    case "isNull":
    case "isBool":
    case "extract":
      return { ...expr, expr: recurse(expr.expr) };
    case "case":
      return {
        ...expr,
        operand: expr.operand ? recurse(expr.operand) : null,
        whens: expr.whens.map((w) => ({ when: recurse(w.when), then: recurse(w.then) })),
        elseExpr: expr.elseExpr ? recurse(expr.elseExpr) : null,
      };
    case "window":
      return {
        ...expr,
        call: recurse(expr.call),
        partitionBy: expr.partitionBy.map(recurse),
        orderBy: expr.orderBy.map((o) => ({ ...o, expr: recurse(o.expr) })),
      };
    default:
      return expr;
  }
}

function transformCore(core: SelectCore, record: (s: Suggestion) => void): SelectCore {
  const next: SelectCore = {
    ...core,
    items: core.items.map((i) => ({ ...i, expr: transformExpr(i.expr, record) })),
    where: core.where ? transformExpr(core.where, record) : null,
    groupBy: core.groupBy.map((g) => isGrouping(g)
      ? { ...g, groups: g.groups.map((keys) => keys.map((key) => transformExpr(key, record))) }
      : transformExpr(g, record)),
    having: core.having ? transformExpr(core.having, record) : null,
    from: core.from
      ? {
          base: core.from.base.kind === "subquery" && core.from.base.query
            ? { ...core.from.base, query: transformQuery(core.from.base.query, record) }
            : core.from.base,
          joins: core.from.joins.map((j) => ({
            ...j,
            on: j.on ? transformExpr(j.on, record) : null,
            table: j.table.kind === "subquery" && j.table.query
              ? { ...j.table, query: transformQuery(j.table.query, record) }
              : j.table,
          })),
        }
      : null,
    windows: core.windows.map((w) => ({
      ...w,
      partitionBy: w.partitionBy.map((e) => transformExpr(e, record)),
      orderBy: w.orderBy.map((o) => ({ ...o, expr: transformExpr(o.expr, record) })),
    })),
  };

  // Comma join with a linking equality in WHERE becomes an explicit
  // inner join. Inner join with that ON predicate keeps exactly the
  // rows the comma form plus WHERE kept.
  if (next.from && next.from.joins.length === 1) {
    const base = tableAlias(next.from.base);
    for (const join of next.from.joins) {
      if (join.type !== "comma" || !next.where) continue;
      const alias = tableAlias(join.table);
      if (!base || !alias || base === alias) continue;
      const parts = conjuncts(next.where);
      const linkIndex = parts.findIndex((part) => {
        if (part.kind !== "binary" || part.op !== "=") return false;
        if (part.left.kind !== "column" || part.right.kind !== "column") return false;
        const left = part.left.table?.toLowerCase();
        const right = part.right.table?.toLowerCase();
        return (left === alias && right === base) || (right === alias && left === base);
      });
      if (linkIndex >= 0) {
        const link = parts[linkIndex];
        join.type = "inner";
        join.on = link;
        next.where = joinConjuncts(parts.filter((_, i) => i !== linkIndex));
        record({
          id: "comma-to-join", title: "Write the comma join as JOIN ... ON",
          rationale: "The linking predicate moves next to the join it belongs to, so a later filter edit cannot delete it by accident.",
          safe: true, applied: true,
          before: `, ${alias} with WHERE ${renderExpr(link)}`,
          after: `INNER JOIN ${alias} ON ${renderExpr(link)}`,
        });
      }
    }
  }

  // DISTINCT over exactly the grouped columns removes nothing, because
  // grouping already yields one row per combination.
  // Subtotals can duplicate detail rows with NULL keys. Repeated sets
  // can also return identical rows, so keep DISTINCT for both forms.
  if (next.distinct && next.groupBy.length > 0 && !coreHasAggregate(next)
      && next.groupBy.every((g) => g.kind === "column")) {
    const grouped = new Set(next.groupBy.map((g) => renderExpr(g)));
    const selected = new Set(next.items.map((i) => renderExpr(i.expr)));
    if (selected.size === grouped.size
      && [...selected].every((s) => grouped.has(s))) {
      next.distinct = false;
      record({
        id: "drop-redundant-distinct", title: "Drop DISTINCT over the grouped columns",
        rationale: "Grouping already returns one row per combination, so DISTINCT has nothing left to remove.",
        safe: true, applied: true, before: "SELECT DISTINCT", after: "SELECT",
      });
    }
  }
  return next;
}

function transformQuery(query: Query, record: (s: Suggestion) => void): Query {
  return {
    ...query,
    ctes: query.ctes.map((c) => ({ ...c, query: transformQuery(c.query, record) })),
    core: transformCore(query.core, record),
    setOp: query.setOp
      ? { ...query.setOp, right: transformQuery(query.setOp.right, record) }
      : null,
    orderBy: query.orderBy.map((o) => ({ ...o, expr: transformExpr(o.expr, record) })),
  };
}

function advisorySuggestions(
  query: Query,
  risks: Risk[],
  schema: Schema | null,
): Suggestion[] {
  const out: Suggestion[] = [];
  const riskIds = new Set(risks.map((r) => r.id));

  if (riskIds.has("unbounded-result")) {
    out.push({
      id: "add-limit", title: "Cap the result with LIMIT",
      rationale: "The right cap depends on the caller, so it is suggested rather than applied. Pair it with a deterministic ORDER BY.",
      safe: false, applied: false, before: "(no LIMIT)", after: "LIMIT 100",
    });
  }
  if (riskIds.has("select-star") && schema) {
    const scopes = collectScopes(query, schema);
    const main = scopes[0];
    const expanded: string[] = [];
    for (const info of main.aliases.values()) {
      if (info.columns) {
        for (const col of info.columns.keys()) expanded.push(`${info.alias}.${col}`);
      }
    }
    if (expanded.length > 0) {
      out.push({
        id: "expand-star", title: "Expand the star to named columns",
        rationale: "The list matches the supplied schema today. It is advisory because a schema change should be a deliberate edit, not a silent widening.",
        safe: false, applied: false, before: "*", after: expanded.join(", "),
      });
    }
  }
  if (riskIds.has("not-in-subquery")) {
    out.push({
      id: "not-in-to-not-exists", title: "Prefer NOT EXISTS over NOT IN",
      rationale: "NOT EXISTS tests each row on its own, so a NULL inside the subquery cannot empty the whole result.",
      safe: false, applied: false,
      before: "x NOT IN (SELECT y FROM t)",
      after: "NOT EXISTS (SELECT 1 FROM t WHERE t.y = x)",
    });
  }
  if (riskIds.has("left-join-filtered")) {
    out.push({
      id: "move-filter-to-on", title: "Decide where the left join filter belongs",
      rationale: "Moving the condition into ON keeps unmatched rows. Leaving it in WHERE drops them. Only the author knows which result is intended.",
      safe: false, applied: false,
      before: "LEFT JOIN t ON ... WHERE t.col = value",
      after: "LEFT JOIN t ON ... AND t.col = value",
    });
  }
  if (riskIds.has("cartesian-join") || riskIds.has("missing-join-predicate")) {
    out.push({
      id: "add-join-predicate", title: "Add the missing join predicate",
      rationale: "The linking keys cannot be guessed safely. Compare the foreign key on one side with the primary key on the other.",
      safe: false, applied: false,
      before: "JOIN t", after: "JOIN t ON t.id = other.t_id",
    });
  }
  if (riskIds.has("function-on-column")) {
    out.push({
      id: "range-instead-of-function", title: "Filter on the bare column",
      rationale: "A date equality through a function becomes a half open range on the column itself, which a plain index can answer. Time zone handling decides the exact bounds, so this stays advisory.",
      safe: false, applied: false,
      before: "DATE(placed_at) = '2026-01-01'",
      after: "placed_at >= '2026-01-01' AND placed_at < '2026-01-02'",
    });
  }
  if (riskIds.has("limit-without-order")) {
    out.push({
      id: "order-before-limit", title: "Order before limiting",
      rationale: "Which rows survive a LIMIT should be a decision, not an accident of storage order.",
      safe: false, applied: false,
      before: "LIMIT n", after: "ORDER BY id LIMIT n",
    });
  }
  return out;
}

// Engines can derive a column name from the exact SELECT expression.
// Even rendering a+1 as a + 1 can break a consumer looking up "a+1".
function preservesOutputNames(query: Query, source: string): boolean {
  return collectScopes(query, null).every(({ core }) => core.items.every(({ expr, alias, span }) => {
    if (alias !== null || expr.kind === "star" || expr.kind === "column") return true;
    return span !== undefined && source.slice(span.start, span.end) === renderExpr(expr);
  }));
}

export function suggestRewrites(
  query: Query,
  risks: Risk[],
  schema: Schema | null,
  source?: string,
): RewriteResult {
  const suggestions: Suggestion[] = [];
  const seen = new Set<string>();
  const record = (s: Suggestion): void => {
    const key = `${s.id}|${s.before}`;
    if (seen.has(key)) return;
    seen.add(key);
    suggestions.push(s);
  };
  const rewritten = transformQuery(clone(query), record);
  // The AST drops identifier quotes and interval syntax, and JS numbers can
  // lose precision or scale. Concatenation precedence varies by dialect.
  const canRender = suggestions.some((s) => s.applied) && source !== undefined
    && !tokenize(source).some((t, i, tokens) =>
      // Comments and hints live in the gaps between tokens. The parser
      // also reduces schema.table.column to table.column for resolution.
      source.slice(tokens[i - 1]?.span.end ?? 0, t.span.start).trim() !== ""
      || (t.text === "." && tokens[i - 2]?.text === ".")
      || t.kind === "quotedIdentifier" || t.kind === "parameter"
      || (t.kind === "keyword" && t.upper === "INTERVAL")
      || (t.kind === "operator" && t.text === "||")
      || (t.kind === "number" && (!Number.isSafeInteger(Number(t.text)) || String(Number(t.text)) !== t.text))
    ) && preservesOutputNames(rewritten, source);
  if (!canRender) {
    for (const s of suggestions) {
      if (!s.applied) continue;
      s.safe = s.applied = false;
      s.rationale = "Check this edit in the original SQL. Rendering the whole query may change its meaning.";
    }
  }
  return {
    suggestions: [...suggestions, ...advisorySuggestions(query, risks, schema)],
    rewrittenSql: canRender ? renderQuery(rewritten) : null,
  };
}
