// Risk flags. Each rule names the evidence in the query, why it matters,
// and the fix a reviewer would ask for. Rules that need column types or
// relationships only fire when a schema is supplied; the rest hold for
// any table shape. Severity is about review urgency, not style taste:
// high means wrong rows or a runaway scan, info means worth knowing.

import type { Expr, Query, SelectCore } from "./ast.ts";
import {
  AGGREGATES, columnRefs, conjuncts, exprContains, groupExpressions, isAggregateCall, isGrouping,
  outputColumns, renderExpr, scopeRefs, tableAlias, walkExpr,
} from "./ast.ts";
import { coreHasAggregate } from "./explain.ts";
import type { CoreScope } from "./scope.ts";
import { collectScopes, resolveColumn } from "./scope.ts";
import type { Schema, TypeCategory } from "./schema.ts";
import { castSignature, typeCategory } from "./schema.ts";
import { tokenize } from "./tokenizer.ts";

export type Severity = "high" | "medium" | "low" | "info";

export interface Risk {
  id: string;
  severity: Severity;
  scope: string;
  clause: string;
  evidence: string;
  message: string;
  fix: string;
}

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };
const SEVERITY_COST: Record<Severity, number> = { high: 25, medium: 12, low: 5, info: 1 };

export function riskScore(risks: Risk[]): number {
  const cost = risks.reduce((sum, r) => sum + SEVERITY_COST[r.severity], 0);
  return Math.max(0, 100 - cost);
}

function aliasesIn(expr: Expr, scope: CoreScope): Set<string> {
  const out = new Set<string>();
  for (const ref of columnRefs(expr)) {
    if (ref.table) {
      const alias = ref.table.toLowerCase();
      const info = scope.aliases.get(alias)
        ?? [...scope.aliases.values()].find((a) => a.tableName === alias);
      if (info) out.add(info.alias);
    } else {
      const resolved = resolveColumn(scope, null, ref.name);
      if (resolved.status === "resolved") out.add(resolved.matches[0].alias);
    }
  }
  return out;
}

function isConstantTrue(expr: Expr): boolean {
  if (expr.kind === "literal") return expr.value === true || expr.value === 1;
  if (expr.kind === "binary" && ["=", "<=", ">="].includes(expr.op)) {
    return renderExpr(expr.left) === renderExpr(expr.right)
      && expr.left.kind === "literal";
  }
  return false;
}

// Predicate contexts where wrapping a column in a function or cast can
// defeat a plain index on that column.
function predicateExprs(core: SelectCore): { expr: Expr; clause: string }[] {
  const out: { expr: Expr; clause: string }[] = [];
  if (core.where) out.push({ expr: core.where, clause: "WHERE" });
  if (core.having) out.push({ expr: core.having, clause: "HAVING" });
  if (core.from) {
    for (const join of core.from.joins) {
      if (join.on) out.push({ expr: join.on, clause: "JOIN ON" });
    }
  }
  return out;
}

function allClauseExprs(core: SelectCore): { expr: Expr; clause: string }[] {
  const out = predicateExprs(core);
  for (const item of core.items) out.push({ expr: item.expr, clause: "SELECT" });
  for (const g of groupExpressions(core.groupBy)) out.push({ expr: g, clause: "GROUP BY" });
  return out;
}

function literalCategory(expr: Expr): TypeCategory | null {
  if (expr.kind !== "literal" || expr.value === null) return null;
  if (typeof expr.value === "number") return "numeric";
  if (typeof expr.value === "boolean") return "boolean";
  if (typeof expr.value === "string") {
    if (expr.value.startsWith("interval ")) return null;
    return "string";
  }
  return null;
}

// Only the direct operand of a lookup can match. An indexed lower(email)
// inside trim(lower(email)) or an unrelated branch must still be reviewed.
function indexedLookups(scope: CoreScope): Set<Expr> {
  const matches = new Set<Expr>();
  const refs = scopeRefs(scope.core);
  if (refs.length !== scope.aliases.size || refs.some((ref) => ref.name?.includes("."))) return matches;
  const unknownShape = [...scope.aliases.values()].some((info) => !info.columns);

  function check(node: Expr, value: Expr): void {
    if (value.kind !== "parameter" && !(value.kind === "literal" && value.value !== null)) return;
    if (node.kind !== "function" && node.kind !== "cast") return;
    if (node.kind === "function" && (node.distinct || node.args.length !== 1)) return;
    const col = node.kind === "cast" ? node.expr : node.args[0];
    if (col.kind !== "column") return;
    if (col.table ? !scope.aliases.has(col.table.toLowerCase()) : unknownShape) return;
    const result = resolveColumn(scope, col.table, col.name);
    if (result.status !== "resolved") return;
    const indexes = result.matches[0].info.table?.expressionIndexes;
    const name = node.kind === "cast" ? castSignature(node.typeName) : node.name.toLowerCase();
    if (indexes?.some((index) => index.column === col.name.toLowerCase()
      && index.kind === node.kind && index.name === name)) matches.add(node);
  }

  function visit(expr: Expr): void {
    if (expr.kind !== "binary") return;
    if (expr.op === "AND" || expr.op === "OR") {
      visit(expr.left);
      visit(expr.right);
    } else if (["=", "<", ">", "<=", ">="].includes(expr.op)) {
      check(expr.left, expr.right);
      check(expr.right, expr.left);
    }
  }
  if (scope.core.where) visit(scope.core.where);
  return matches;
}

// Preserve expression structure and literal spelling. Only identifier names
// fold case. Never resolve the columns of a nested query in the outer scope.
function groupName(scope: CoreScope, expr: Expr): string {
  function parts(node: Expr): unknown[] {
    const kind = node.kind;
    switch (node.kind) {
      case "column": {
        let table = node.table?.toLowerCase() ?? null;
        if (!table) {
          const resolved = resolveColumn(scope, null, node.name);
          if (resolved.status === "resolved") table = resolved.matches[0].alias;
          else if (resolved.status === "unverifiable" && scope.aliases.size === 1) {
            table = [...scope.aliases.keys()][0];
          }
        }
        return [kind, table, node.name.toLowerCase()];
      }
      case "literal":
      case "parameter": return [kind, node.raw];
      case "star": return [kind, node.table?.toLowerCase()];
      case "binary": return [kind, node.op, parts(node.left), parts(node.right)];
      case "unary": return [kind, node.op, parts(node.expr)];
      case "isNull": return [kind, node.negated, parts(node.expr)];
      case "isBool": return [kind, node.negated, node.value, parts(node.expr)];
      case "between": return [kind, node.negated, parts(node.expr), parts(node.low), parts(node.high)];
      case "inList": return [kind, node.negated, parts(node.expr), node.items.map(parts)];
      case "case": return [kind, node.operand && parts(node.operand),
        node.whens.map((w) => [parts(w.when), parts(w.then)]), node.elseExpr && parts(node.elseExpr)];
      case "cast": return [kind, node.typeName.toLowerCase(), parts(node.expr)];
      case "extract": return [kind, node.field.toLowerCase(), parts(node.expr)];
      case "function": return [kind, node.name.toLowerCase(), node.distinct, node.star, node.args.map(parts)];
      case "inSubquery": return [kind, node.negated, parts(node.expr), node.query];
      case "exists":
      case "scalarSubquery": return [kind, node.query];
      case "window": return [kind, node];
    }
  }
  return JSON.stringify(parts(expr), (key, value) => key === "span" ? undefined : value);
}

// A primary key can determine the other fields only if it survives every
// subtotal. Both ROLLUP and CUBE include a level with no keys.
function requiredKeys(scope: CoreScope): Set<string> {
  const required = new Set<string>();
  for (const item of scope.core.groupBy) {
    if (!isGrouping(item)) required.add(groupName(scope, item));
    else if (item.kind === "groupingSets") {
      const counts = new Map<string, number>();
      for (const set of item.groups) {
        for (const key of new Set(set.map((g) => groupName(scope, g)))) {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      for (const [key, count] of counts) if (count === item.groups.length) required.add(key);
    }
  }
  return required;
}

function usesOnlyGroupedValues(
  scope: CoreScope, expr: Expr, grouped: Set<string>, required: Set<string>,
): boolean {
  let valid = true;
  walkExpr(expr, (node) => {
    if (!valid || isAggregateCall(node) || node.kind === "window") return "skip";
    // GROUPING arguments are checked in all clauses below.
    if (node.kind === "function" && node.name.toLowerCase() === "grouping") return "skip";
    if (grouped.has(groupName(scope, node))) return "skip";
    if (node.kind !== "column") return;
    const resolved = resolveColumn(scope, node.table, node.name);
    const info = resolved.status === "resolved" ? resolved.matches[0].info : null;
    valid = !!info?.table && info.table.primaryKey.length > 0
      && info.table.primaryKey.every((name) =>
        required.has(groupName(scope, { kind: "column", table: info.alias, name })));
  });
  return valid;
}

function checkScope(scope: CoreScope, schema: Schema | null, risks: Risk[], matchIndexes: boolean): void {
  const { core, query, label } = scope;
  const add = (risk: Omit<Risk, "scope">): void => {
    risks.push({ ...risk, scope: label });
  };

  // Duplicate aliases make every qualified reference ambiguous.
  const seenAliases = new Set<string>();
  for (const ref of scopeRefs(core)) {
    const alias = tableAlias(ref);
    if (seenAliases.has(alias)) {
      add({
        id: "duplicate-alias", severity: "high", clause: "FROM",
        evidence: alias,
        message: `Alias ${alias} is used for more than one source, so qualified references cannot be resolved with confidence.`,
        fix: "Give each source a distinct alias.",
      });
    }
    seenAliases.add(alias);
  }

  // Unknown tables, only judged when a schema was supplied.
  if (schema) {
    for (const ref of scopeRefs(core)) {
      if (ref.kind !== "table" || !ref.name) continue;
      const base = ref.name.split(".").pop()?.toLowerCase() ?? "";
      if (!scope.cteNames.has(base) && !schema.tables.has(base)) {
        add({
          id: "unknown-table", severity: "high", clause: "FROM",
          evidence: ref.name,
          message: `Table ${ref.name} is not in the supplied schema, so its columns cannot be checked.`,
          fix: "Fix the table name or add the table to the schema.",
        });
      }
    }
  }

  // Column resolution with a schema or known CTE and subquery shapes.
  const reportedColumns = new Set<string>();
  const expressions = allClauseExprs(core);
  const sortNames = new Set<string>();
  if (query.orderBy.length) {
    if (!query.setOp) {
      // An explicit alias can disambiguate a bare sort key. Selecting
      // o.id alone can still leave ORDER BY id ambiguous in a join.
      for (const { alias } of core.items) {
        if (alias) sortNames.add(alias.toLowerCase());
      }
      for (const { expr } of query.orderBy) expressions.push({ expr, clause: "ORDER BY" });
    } else {
      // A combined result has no single input scope. Check simple names
      // only when every projection is known. Some engines also accept
      // output names from later branches, so allow those as well.
      let known = true;
      for (let branch: Query | undefined = query; branch; branch = branch.setOp?.right) {
        for (const { alias, expr } of branch.core.items) {
          const name = alias ?? (expr.kind === "column" ? expr.name : null);
          if (name) sortNames.add(name.toLowerCase());
          else known = false;
        }
      }
      for (const { expr } of query.orderBy) {
        if (known && expr.kind === "column" && !expr.table && !sortNames.has(expr.name.toLowerCase())) {
          add({
            id: "unknown-column", severity: "high", clause: "ORDER BY",
            evidence: expr.name,
            message: `No branch of the set operation projects a column named ${expr.name}.`,
            fix: "Order by a result column or give the selected expression an explicit alias.",
          });
        }
      }
    }
  }
  for (const { expr, clause } of expressions) {
    for (const ref of columnRefs(expr)) {
      const key = `${clause}:${ref.table ?? ""}.${ref.name}`.toLowerCase();
      if (reportedColumns.has(key)) continue;
      if (clause === "ORDER BY" && !ref.table && sortNames.has(ref.name.toLowerCase())) continue;
      // A bare name matching a select alias in GROUP BY or HAVING is a
      // reference to the output column in most dialects.
      if (!ref.table && (clause === "GROUP BY" || clause === "HAVING")
        && core.items.some((i) => i.alias?.toLowerCase() === ref.name.toLowerCase())) {
        continue;
      }
      const resolution = resolveColumn(scope, ref.table, ref.name);
      if (resolution.status === "ambiguous") {
        reportedColumns.add(key);
        add({
          id: "ambiguous-column", severity: "high", clause,
          evidence: ref.name,
          message: `Column ${ref.name} exists on ${resolution.matches.map((m) => m.alias).join(" and ")}, so the engine either refuses it or picks one silently depending on dialect.`,
          fix: "Qualify the column with its table alias.",
        });
      } else if (resolution.status === "unknown" && (schema || ref.table)) {
        reportedColumns.add(key);
        add({
          id: "unknown-column", severity: "high", clause,
          evidence: renderExpr(ref),
          message: `Column ${renderExpr(ref)} does not resolve against the known tables in scope.`,
          fix: "Fix the column name or qualify it with the right alias.",
        });
      }
    }
  }

  // Star projection.
  for (const item of core.items) {
    if (item.expr.kind === "star") {
      add({
        id: "select-star", severity: "medium", clause: "SELECT",
        evidence: renderExpr(item.expr),
        message: "SELECT * pulls every column, including ones added later, and hides which columns the caller depends on.",
        fix: "List the columns the caller actually needs.",
      });
    }
  }

  // Duplicate output names.
  const outputNames = outputColumns(query).filter((n): n is string => n !== null);
  const dupOutputs = outputNames.filter((n, i) => outputNames.indexOf(n) !== i);
  if (dupOutputs.length > 0) {
    add({
      id: "duplicate-output-column", severity: "low", clause: "SELECT",
      evidence: [...new Set(dupOutputs)].join(", "),
      message: "Two output columns share a name, so callers reading by name get whichever the driver returns first.",
      fix: "Alias one of the columns.",
    });
  }

  // Join shape: cartesian products, missing predicates, implicit joins.
  if (core.from && core.from.joins.length > 0) {
    const prior = new Set<string>([tableAlias(core.from.base)]);
    // Equality edges from WHERE, used to judge comma joins.
    const whereEdges: [string, string][] = [];
    for (const part of conjuncts(core.where)) {
      if (part.kind === "binary" && part.op === "=") {
        const left = aliasesIn(part.left, scope);
        const right = aliasesIn(part.right, scope);
        for (const a of left) for (const b of right) if (a !== b) whereEdges.push([a, b]);
      }
    }
    const connected = new Set<string>([tableAlias(core.from.base)]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [a, b] of whereEdges) {
        if (connected.has(a) && !connected.has(b)) { connected.add(b); grew = true; }
        if (connected.has(b) && !connected.has(a)) { connected.add(a); grew = true; }
      }
    }

    for (const join of core.from.joins) {
      const alias = tableAlias(join.table);
      if (join.type === "cross") {
        add({
          id: "cartesian-join", severity: "high", clause: "FROM",
          evidence: `CROSS JOIN ${alias}`,
          message: "A cross join pairs every row on one side with every row on the other. Row counts multiply, which is rarely the intent outside small lookup tables.",
          fix: "Add a join predicate, or keep the cross join only for a deliberately tiny dimension.",
        });
      } else if (join.type === "comma") {
        if (!connected.has(alias)) {
          add({
            id: "cartesian-join", severity: "high", clause: "FROM",
            evidence: `, ${alias}`,
            message: `Nothing in WHERE connects ${alias} to the other tables, so every row pairs with every ${alias} row.`,
            fix: `Add an equality predicate linking ${alias} to another table, or write an explicit JOIN ... ON.`,
          });
        } else {
          add({
            id: "implicit-join", severity: "low", clause: "FROM",
            evidence: `, ${alias}`,
            message: "The join rule hides in WHERE among the filters, where a later edit can delete it and silently create a cartesian product.",
            fix: "Move the linking predicate into an explicit JOIN ... ON.",
          });
        }
      } else if (!join.on && !join.using) {
        add({
          id: "missing-join-predicate", severity: "high", clause: "FROM",
          evidence: `${join.type.toUpperCase()} JOIN ${alias}`,
          message: "This join has no ON or USING clause, so it pairs every row with every row like a cross join.",
          fix: "Add the ON predicate that links the two sides.",
        });
      } else if (join.on) {
        const referenced = aliasesIn(join.on, scope);
        if (isConstantTrue(join.on) || !referenced.has(alias)
          || ![...referenced].some((a) => prior.has(a))) {
          add({
            id: "missing-join-predicate", severity: "high", clause: "FROM",
            evidence: renderExpr(join.on),
            message: `The ON clause never links ${alias} to a table before it, so rows pair up without a matching rule.`,
            fix: `Compare a key on ${alias} with a key on an earlier table.`,
          });
        }
      }
      prior.add(alias);
    }

    // A WHERE filter on the nullable side of a left join quietly turns
    // it into an inner join.
    const leftAliases = new Set(
      core.from.joins.filter((j) => j.type === "left").map((j) => tableAlias(j.table)),
    );
    if (leftAliases.size > 0 && core.where) {
      for (const part of conjuncts(core.where)) {
        if (part.kind === "binary" && part.op === "OR") continue;
        const referenced = aliasesIn(part, scope);
        const hit = [...referenced].find((a) => leftAliases.has(a));
        if (!hit) continue;
        const isNullCheck = part.kind === "isNull" && !part.negated;
        if (isNullCheck) continue;
        add({
          id: "left-join-filtered", severity: "medium", clause: "WHERE",
          evidence: renderExpr(part),
          message: `This WHERE condition rejects rows where ${hit} did not match, because NULL comparisons are not true. The LEFT JOIN behaves like an INNER JOIN.`,
          fix: "Move the condition into the ON clause to keep unmatched rows, or write INNER JOIN if dropping them is intended.",
        });
      }
    }
  }

  // Predicate level checks.
  const indexed = matchIndexes ? indexedLookups(scope) : null;
  for (const { expr, clause } of predicateExprs(core)) {
    walkExpr(expr, (node) => {
      if (node.kind === "binary" && ["=", "<>", "<", "<=", ">", ">="].includes(node.op)) {
        const nullSide = [node.left, node.right].find(
          (s) => s.kind === "literal" && s.value === null,
        );
        if (nullSide && (node.op === "=" || node.op === "<>")) {
          add({
            id: "null-comparison", severity: "high", clause,
            evidence: renderExpr(node),
            message: "Comparing to NULL with = or <> is never true, because NULL means unknown. This condition matches no rows.",
            fix: node.op === "=" ? "Write IS NULL instead." : "Write IS NOT NULL instead.",
          });
        }
        // Implicit conversion, judged only with known column types.
        for (const [colSide, litSide] of [[node.left, node.right], [node.right, node.left]] as [Expr, Expr][]) {
          if (colSide.kind !== "column") continue;
          const litCat = literalCategory(litSide);
          if (!litCat) continue;
          const resolution = resolveColumn(scope, colSide.table, colSide.name);
          const column = resolution.matches[0]?.column;
          if (!column || column.category === "unknown") continue;
          const mismatch =
            (column.category === "numeric" && litCat === "string")
            || (column.category === "string" && litCat === "numeric")
            || (column.category === "boolean" && litCat !== "boolean");
          if (mismatch) {
            add({
              id: "implicit-conversion", severity: "medium", clause,
              evidence: renderExpr(node),
              message: `${renderExpr(colSide)} is ${column.typeName} but is compared to a ${litCat} literal. The engine converts one side per row, which can defeat an index and change matching rules.`,
              fix: "Compare against a literal of the column type, or cast the literal once.",
            });
          }
        }
        // Column against column of a different type family.
        if (node.left.kind === "column" && node.right.kind === "column") {
          const leftCol = resolveColumn(scope, node.left.table, node.left.name).matches[0]?.column;
          const rightCol = resolveColumn(scope, node.right.table, node.right.name).matches[0]?.column;
          if (leftCol && rightCol
            && leftCol.category !== "unknown" && rightCol.category !== "unknown"
            && leftCol.category !== rightCol.category
            && !(leftCol.category === "date" && rightCol.category === "timestamp")
            && !(leftCol.category === "timestamp" && rightCol.category === "date")) {
            add({
              id: "implicit-conversion", severity: "medium", clause,
              evidence: renderExpr(node),
              message: `${renderExpr(node.left)} is ${leftCol.typeName} and ${renderExpr(node.right)} is ${rightCol.typeName}. Comparing across type families forces a per row conversion.`,
              fix: "Align the column types, or cast the narrower side explicitly.",
            });
          }
        }
      }
      if (node.kind === "binary" && (node.op === "LIKE" || node.op === "ILIKE" || node.op.startsWith("NOT"))) {
        if (node.right.kind === "literal" && typeof node.right.value === "string"
          && node.right.value.startsWith("%")) {
          add({
            id: "leading-wildcard-like", severity: "medium", clause,
            evidence: renderExpr(node),
            message: "A LIKE pattern starting with % cannot use a plain index on the column, so the engine scans and tests every row.",
            fix: "Anchor the pattern at the start, or use a trigram or full text index for contains searches.",
          });
        }
      }
      if (node.kind === "function" && !AGGREGATES.has(node.name.toLowerCase())
          && !(clause === "HAVING" && node.name.toLowerCase() === "grouping")) {
        const wrapsColumn = node.args.some((a) => columnRefs(a).length > 0);
        if (wrapsColumn && !indexed?.has(node)) {
          add({
            id: "function-on-column", severity: "medium", clause,
            evidence: renderExpr(node),
            message: `${node.name}(...) wraps a column inside a filter. A plain index on the column may not cover this expression.`,
            fix: "Rewrite as a range on the bare column where possible, or add a functional index on the same expression.",
          });
        }
      }
      if (node.kind === "cast" && !indexed?.has(node) && columnRefs(node.expr).length > 0) {
        add({
          id: "cast-on-column", severity: "medium", clause,
          evidence: renderExpr(node),
          message: "Casting the filtered column may prevent a lookup on a plain index.",
          fix: "Cast the compared value instead, or store the column in the type being filtered on.",
        });
      }
      if (node.kind === "inList" && node.negated
        && node.items.some((i) => i.kind === "literal" && i.value === null)) {
        add({
          id: "not-in-null", severity: "high", clause,
          evidence: renderExpr(node),
          message: "NOT IN with NULL in the list is never true, because the value might equal the unknown entry. This condition matches no rows.",
          fix: "Remove NULL from the list, or test IS NOT NULL separately.",
        });
      }
      if (node.kind === "inSubquery" && node.negated) {
        add({
          id: "not-in-subquery", severity: "medium", clause,
          evidence: renderExpr(node.expr) + " NOT IN (subquery)",
          message: "If the subquery returns even one NULL, NOT IN matches no rows at all. That failure is silent and data dependent.",
          fix: "Use NOT EXISTS, which handles NULLs row by row, or filter NULLs out of the subquery.",
        });
      }
      if (node.kind === "binary" && node.op === "OR") {
        const leftAliases = aliasesIn(node.left, scope);
        const rightAliases = aliasesIn(node.right, scope);
        const disjoint = leftAliases.size > 0 && rightAliases.size > 0
          && ![...leftAliases].some((a) => rightAliases.has(a));
        if (disjoint && clause === "WHERE") {
          add({
            id: "or-across-tables", severity: "low", clause,
            evidence: renderExpr(node),
            message: "This OR spans columns from different tables, which often blocks index use on both sides and can duplicate rows across joins.",
            fix: "Split into a UNION of two filtered branches, or confirm the scan cost is acceptable.",
          });
        }
      }
    });
  }

  // Aggregates and windows in clauses that run before grouping.
  const misplaced = (expr: Expr | null, clause: string): void => {
    if (!expr) return;
    if (exprContains(expr, isAggregateCall)) {
      add({
        id: "aggregate-in-where", severity: "high", clause,
        evidence: renderExpr(expr),
        message: `Aggregates are computed after ${clause} runs, so an aggregate here is invalid or means something other than intended.`,
        fix: "Move the condition to HAVING, or compute the aggregate in a subquery first.",
      });
    }
    if (exprContains(expr, (e) => e.kind === "window")) {
      add({
        id: "window-in-where", severity: "high", clause,
        evidence: renderExpr(expr),
        message: `Window functions run after ${clause}, so filtering on one here is invalid. Wrap the query and filter outside.`,
        fix: "Compute the window value in a common table expression, then filter in the outer query.",
      });
    }
  };
  misplaced(core.where, "WHERE");
  const keys = groupExpressions(core.groupBy);
  for (const g of keys) misplaced(g, "GROUP BY");
  if (core.having && exprContains(core.having, (e) => e.kind === "window")) {
    misplaced(core.having, "HAVING");
  }

  // Nested aggregates.
  for (const item of core.items) {
    walkExpr(item.expr, (node) => {
      if (isAggregateCall(node) && node.kind === "function"
        && node.args.some((a) => exprContains(a, isAggregateCall))) {
        add({
          id: "nested-aggregate", severity: "high", clause: "SELECT",
          evidence: renderExpr(node),
          message: "An aggregate inside another aggregate has no meaning at one grouping level.",
          fix: "Compute the inner aggregate in a subquery, then aggregate its result outside.",
        });
      }
    });
  }

  // Ungrouped columns beside aggregates.
  const extended = core.groupBy.some(isGrouping);
  const grouped = new Set(keys.map((g) => groupName(scope, g)));
  for (const { expr, clause } of expressions) {
    walkExpr(expr, (node) => {
      if (node.kind !== "function" || node.name.toLowerCase() !== "grouping") return;
      if (["SELECT", "HAVING", "ORDER BY"].includes(clause) && !node.distinct
          && node.args.length && node.args.every((arg) => grouped.has(groupName(scope, arg)))) return;
      add({
        id: "invalid-grouping", severity: "high", clause, evidence: renderExpr(node),
        message: "GROUPING needs one or more grouping expressions from this query level.",
        fix: "Use GROUPING in SELECT, HAVING or ORDER BY with the same expressions as GROUP BY.",
      });
    });
  }
  if ((coreHasAggregate(core) || extended) && core.groupBy.length > 0) {
    const required = requiredKeys(scope);
    const aliases = new Set(keys.flatMap((key) =>
      key.kind === "column" && !key.table && resolveColumn(scope, null, key.name).status !== "resolved"
        ? [key.name.toLowerCase()] : []));
    for (const item of core.items) {
      if (item.alias && aliases.has(item.alias.toLowerCase())) continue;
      if (!usesOnlyGroupedValues(scope, item.expr, grouped, required)) {
        add({
          id: "ungrouped-column", severity: "high", clause: "SELECT",
          evidence: renderExpr(item.expr),
          message: "This column is neither grouped nor aggregated, so its value per group is undefined. Strict engines refuse the query; lenient ones return an arbitrary row.",
          fix: "Add it to GROUP BY, aggregate it, or group by the table primary key.",
        });
      }
    }
  }

  if (core.having && !coreHasAggregate(core) && core.groupBy.length === 0) {
    add({
      id: "having-without-aggregate", severity: "low", clause: "HAVING",
      evidence: renderExpr(core.having),
      message: "HAVING without grouping or aggregates filters the single aggregate row, which is rarely the intent.",
      fix: "Use WHERE for row filters before grouping.",
    });
  }

  if (core.distinct && core.from && core.from.joins.length > 0 && !coreHasAggregate(core)) {
    add({
      id: "distinct-over-join", severity: "info", clause: "SELECT",
      evidence: "SELECT DISTINCT",
      message: "DISTINCT over a join often papers over duplicate rows the join produced. It costs a dedupe pass and can hide a missing join predicate.",
      fix: "Confirm duplicates are expected, or fix the join so each row appears once.",
    });
  }

  // Window shape.
  for (const item of core.items) {
    walkExpr(item.expr, (node) => {
      if (node.kind !== "window" || node.call.kind !== "function") return;
      const fn = node.call.name.toLowerCase();
      if (["row_number", "rank", "dense_rank", "lag", "lead", "first_value", "nth_value"].includes(fn)
        && node.orderBy.length === 0 && !(node.frame ?? "").startsWith("WINDOW")) {
        add({
          id: "window-without-order", severity: "medium", clause: "SELECT",
          evidence: renderExpr(node),
          message: `${node.call.name} without ORDER BY inside OVER assigns positions in whatever order rows arrive, so results change between runs.`,
          fix: "Add an ORDER BY inside OVER that makes the ordering deterministic, with a tiebreaker key.",
        });
      }
      if (node.partitionBy.length === 0 && !(node.frame ?? "").startsWith("WINDOW")) {
        add({
          id: "window-whole-result", severity: "info", clause: "SELECT",
          evidence: renderExpr(node),
          message: "This window spans the whole result with no PARTITION BY. That is correct for global ranks and running totals, and a surprise when a per group value was intended.",
          fix: "Add PARTITION BY if the calculation should restart per group.",
        });
      }
    });
  }

  // Aggregate fanout across a one to many join, schema permitting.
  if (schema && core.from && coreHasAggregate(core)) {
    const aliasTables = new Map<string, string>();
    for (const info of scope.aliases.values()) {
      if (info.tableName) aliasTables.set(info.alias, info.tableName);
    }
    for (const rel of schema.relationships) {
      if (rel.cardinality !== "many-to-one") continue;
      const manyAlias = [...aliasTables.entries()].find(([, t]) => t === rel.fromTable)?.[0];
      const oneAlias = [...aliasTables.entries()].find(([, t]) => t === rel.toTable)?.[0];
      if (!manyAlias || !oneAlias) continue;
      for (const item of core.items) {
        walkExpr(item.expr, (node) => {
          if (!isAggregateCall(node) || node.kind !== "function") return;
          const fn = node.name.toLowerCase();
          if (!["sum", "avg", "count"].includes(fn)) return;
          const argAliases = new Set<string>();
          for (const arg of node.args) {
            for (const a of aliasesIn(arg, scope)) argAliases.add(a);
          }
          if (argAliases.has(oneAlias)) {
            add({
              id: "aggregate-fanout", severity: "medium", clause: "SELECT",
              evidence: renderExpr(node),
              message: `Joining ${rel.toTable} to ${rel.fromTable} can repeat each ${rel.toTable} row once per matching ${rel.fromTable} row, so this aggregate can count the same value several times.`,
              fix: "Aggregate before joining, count distinct keys, or confirm the join cannot duplicate rows.",
            });
          }
        });
      }
    }
  }

  // Correlated and scalar subqueries.
  for (const { expr, clause } of allClauseExprs(core)) {
    walkExpr(expr, (node) => {
      if (node.kind === "scalarSubquery") {
        add({
          id: "scalar-subquery", severity: "info", clause,
          evidence: "(subquery)",
          message: "A scalar subquery in the output runs per row in many engines and must return at most one row, or the query fails at run time.",
          fix: "Consider a join against a pre aggregated subquery instead.",
        });
      }
    });
  }

  // Result size and determinism, judged on the outermost query shape.
  const isOuter = scope.label === "Main query";
  const boundedGroups = !query.setOp && keys.length === 0 && (coreHasAggregate(core) || extended);
  const singleAggregateRow = boundedGroups && core.groupBy.every((item) =>
    isGrouping(item) && item.groups.length === 1);
  if (isOuter && query.limit === null && !query.limitAll && !boundedGroups) {
    add({
      id: "unbounded-result", severity: "medium", clause: "LIMIT",
      evidence: "(no LIMIT)",
      message: "Nothing caps the result size. As tables grow, this returns more rows, more memory, and slower responses with no code change.",
      fix: "Add a LIMIT sized for the caller, with ORDER BY so the kept rows are the intended ones.",
    });
  }
  if (query.limit !== null && query.limit > 10000) {
    add({
      id: "large-limit", severity: "low", clause: "LIMIT",
      evidence: `LIMIT ${query.limit}`,
      message: "A limit this large rarely protects anything. The caller still receives and parses a big payload.",
      fix: "Page through results with a smaller limit and a stable sort key.",
    });
  }
  if (query.limit !== null && !query.limitAll && query.orderBy.length === 0 && !singleAggregateRow) {
    add({
      id: "limit-without-order", severity: "medium", clause: "LIMIT",
      evidence: `LIMIT ${query.limit}`,
      message: "LIMIT without ORDER BY keeps an arbitrary subset of rows. The subset can change after vacuuming, indexing, or a plan change.",
      fix: "Order by a deterministic key, ideally ending in a unique column.",
    });
  }
  if (query.offset !== null && query.offset > 0 && query.orderBy.length === 0) {
    add({
      id: "offset-without-order", severity: "medium", clause: "OFFSET",
      evidence: `OFFSET ${query.offset}`,
      message: "OFFSET without ORDER BY skips an arbitrary set of rows, so pages can overlap or miss rows between calls.",
      fix: "Add a deterministic ORDER BY before paging.",
    });
  }
  if (!isOuter && query.orderBy.length > 0 && query.limit === null && !query.limitAll) {
    add({
      id: "subquery-order-without-limit", severity: "low", clause: "ORDER BY",
      evidence: "ORDER BY in subquery",
      message: "Sorting inside a subquery without LIMIT does no useful work, because the outer query is free to return rows in any order.",
      fix: "Move the ORDER BY to the outer query, or add the LIMIT that makes the inner sort matter.",
    });
  }

  // Set operation shape.
  if (query.setOp) {
    const leftCount = core.items.length;
    const rightCount = query.setOp.right.core.items.length;
    const leftStar = core.items.some((i) => i.expr.kind === "star");
    const rightStar = query.setOp.right.core.items.some((i) => i.expr.kind === "star");
    if (!leftStar && !rightStar && leftCount !== rightCount) {
      add({
        id: "set-op-column-mismatch", severity: "high", clause: query.setOp.op.toUpperCase(),
        evidence: `${leftCount} columns against ${rightCount}`,
        message: "Both branches of a set operation must return the same number of columns in the same order.",
        fix: "Align the branch column lists.",
      });
    }
    if (query.setOp.op === "union" && !query.setOp.all) {
      add({
        id: "union-dedupes", severity: "info", clause: "UNION",
        evidence: "UNION",
        message: "Plain UNION removes duplicate rows across branches, which costs a sort or hash pass over the whole result.",
        fix: "Use UNION ALL when duplicates are impossible or acceptable.",
      });
    }
  }

  if (query.recursive) {
    add({
      id: "recursive-cte", severity: "info", clause: "WITH",
      evidence: "WITH RECURSIVE",
      message: "A recursive common table expression runs until its stopping condition fails. A missing or weak condition turns it into an unbounded loop.",
      fix: "Confirm the recursive branch strictly shrinks toward the stopping condition, and cap depth where the dialect allows.",
    });
  }
}

export function findRisks(query: Query, schema: Schema | null, source?: string): Risk[] {
  const scopes = collectScopes(query, schema);
  const risks: Risk[] = [];
  // Identifier quotes and the first component of a three-part column
  // reference are lost in the AST. Keep warnings when identity is uncertain.
  const matchIndexes = !!schema && !!source
    && [...schema.tables.values()].some((t) => t.expressionIndexes?.length)
    && !tokenize(source).some((t, i, tokens) =>
      t.kind === "quotedIdentifier" || (t.text === "." && tokens[i - 2]?.text === "."));
  for (const scope of scopes) checkScope(scope, schema, risks, matchIndexes);

  // Correlated subqueries: an inner scope referencing an outer alias.
  for (const scope of scopes) {
    if (scope.depth === 0) continue;
    const referenced = new Set<string>();
    for (const { expr } of allClauseExprs(scope.core)) {
      for (const ref of columnRefs(expr)) {
        if (ref.table) referenced.add(ref.table.toLowerCase());
      }
    }
    const correlated = [...referenced].filter(
      (a) => scope.outerAliases.has(a) && !scope.aliases.has(a),
    );
    if (correlated.length > 0) {
      risks.push({
        id: "correlated-subquery", severity: "medium", scope: scope.label,
        clause: "WHERE", evidence: correlated.join(", "),
        message: "This subquery references the outer query, so it can run once per outer row instead of once overall.",
        fix: "Rewrite as a join or EXISTS against a pre aggregated set when row counts are large.",
      });
    }
  }

  // Unused common table expressions.
  const usedTables = new Set<string>();
  for (const scope of scopes) {
    for (const ref of scopeRefs(scope.core)) {
      if (ref.kind === "table" && ref.name) {
        usedTables.add(ref.name.split(".").pop()?.toLowerCase() ?? "");
      }
    }
  }
  for (const cte of query.ctes) {
    if (!usedTables.has(cte.name.toLowerCase())) {
      risks.push({
        id: "unused-cte", severity: "low", scope: "Main query", clause: "WITH",
        evidence: cte.name,
        message: `Common table expression ${cte.name} is prepared but never read. It adds review surface and, in some engines, real work.`,
        fix: "Remove it, or reference it where it was meant to be used.",
      });
    }
  }

  // Dedupe identical findings from overlapping walks, then sort by
  // severity so the review starts with wrong row risks.
  const seen = new Set<string>();
  const deduped = risks.filter((r) => {
    const key = `${r.scope}|${r.id}|${r.evidence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  deduped.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    || a.id.localeCompare(b.id)
    || a.evidence.localeCompare(b.evidence));
  return deduped;
}

export { typeCategory };
