// Labeled evaluation cases. Each case pins the exact risk identifier
// set, so a rule that starts over firing or goes quiet fails loudly
// instead of drifting. Refusal cases pin the refusal kind, because an
// unsupported statement and a malformed one need different responses.

import { analyzeSql } from "./analyze.ts";
import { SAMPLE_SCHEMA } from "./schema.ts";
import { SqlRefusal } from "./tokenizer.ts";

export interface EvalCase {
  name: string;
  sql: string;
  useSchema: boolean;
  expectedRisks?: string[];
  expectedSuggestions?: string[];
  refusal?: "unsupported" | "invalid";
  summaryIncludes?: string;
}

export const EVAL_CASES: EvalCase[] = [
  {
    name: "rollup with detail, subtotals and grand total",
    sql: "SELECT status, customer_id, SUM(total_cents) AS total FROM orders GROUP BY ROLLUP(status, customer_id) ORDER BY status, customer_id LIMIT 50",
    useSchema: true, expectedRisks: [], summaryIncludes: "3 grouping sets",
  },
  {
    name: "missing column in a grouping alternative",
    sql: "SELECT COUNT(*) FROM orders GROUP BY GROUPING SETS ((status), (typo), ())",
    useSchema: true, expectedRisks: ["unknown-column", "unbounded-result"],
  },
  {
    name: "grouping argument outside the grouping keys",
    sql: "SELECT COUNT(*) FROM orders GROUP BY ROLLUP(status) HAVING GROUPING(customer_id) = 0",
    useSchema: true, expectedRisks: ["invalid-grouping", "unbounded-result"],
  },
  {
    name: "empty alternatives list",
    sql: "SELECT COUNT(*) FROM orders GROUP BY GROUPING SETS ()",
    useSchema: false, refusal: "invalid",
  },
  {
    name: "cube after a plain key",
    sql: "SELECT COUNT(*) FROM orders GROUP BY customer_id, CUBE(status)",
    useSchema: true, expectedRisks: ["unbounded-result"], summaryIncludes: "2 grouping sets",
  },
  {
    name: "clean bounded join",
    sql: "SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid' ORDER BY o.id LIMIT 50",
    useSchema: true, expectedRisks: [],
    summaryIncludes: "At most 50 rows are returned",
  },
  {
    name: "star and unbounded",
    sql: "SELECT * FROM orders",
    useSchema: true, expectedRisks: ["select-star", "unbounded-result"],
    expectedSuggestions: ["add-limit", "expand-star"],
  },
  {
    name: "cartesian comma join",
    sql: "SELECT o.id, c.name FROM orders o, customers c",
    useSchema: true, expectedRisks: ["cartesian-join", "unbounded-result"],
  },
  {
    name: "implicit join connected in where",
    sql: "SELECT o.id, c.name FROM orders o, customers c WHERE o.customer_id = c.id ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["implicit-join"],
    expectedSuggestions: ["comma-to-join"],
  },
  {
    name: "join on constant",
    sql: "SELECT o.id, c.name FROM orders o JOIN customers c ON 1 = 1 ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["missing-join-predicate"],
  },
  {
    name: "left join filtered in where",
    sql: "SELECT c.id, c.name FROM customers c LEFT JOIN orders o ON o.customer_id = c.id WHERE o.status = 'paid' ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["left-join-filtered"],
    expectedSuggestions: ["move-filter-to-on"],
  },
  {
    name: "function and cast on columns",
    sql: "SELECT c.id FROM customers c JOIN orders o ON o.customer_id = c.id WHERE lower(c.email) = 'a@example.com' AND CAST(o.total_cents AS text) = '100' ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["cast-on-column", "function-on-column"],
  },
  {
    name: "null comparison advisory",
    sql: "SELECT o.id FROM orders o WHERE o.customer_id = NULL ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["null-comparison"],
    expectedSuggestions: ["null-comparison-fix"],
  },
  {
    name: "not in subquery",
    sql: "SELECT c.id FROM customers c WHERE c.id NOT IN (SELECT customer_id FROM orders) ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["not-in-subquery"],
    expectedSuggestions: ["not-in-to-not-exists"],
  },
  {
    name: "not in list with null",
    sql: "SELECT o.id FROM orders o WHERE o.status NOT IN ('paid', NULL) ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["not-in-null"],
  },
  {
    name: "aggregate window ranking",
    sql: "SELECT c.segment, count(*) AS orders, sum(o.total_cents) AS revenue, rank() OVER (ORDER BY sum(o.total_cents) DESC) AS rnk FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.segment HAVING count(*) > 5 ORDER BY revenue DESC LIMIT 10",
    useSchema: true, expectedRisks: ["window-whole-result"],
    summaryIncludes: "grouped by c.segment",
  },
  {
    name: "cte feeding a join",
    sql: "WITH paid AS (SELECT customer_id, sum(total_cents) AS revenue FROM orders WHERE status = 'paid' GROUP BY customer_id) SELECT c.name, p.revenue FROM customers c JOIN paid p ON p.customer_id = c.id ORDER BY p.revenue DESC LIMIT 20",
    useSchema: true, expectedRisks: [],
  },
  {
    name: "ambiguous column with schema",
    sql: "SELECT id FROM orders o JOIN customers c ON c.id = o.customer_id ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["ambiguous-column"],
  },
  {
    name: "unknown column with schema",
    sql: "SELECT o.nope FROM orders o ORDER BY o.id LIMIT 5",
    useSchema: true, expectedRisks: ["unknown-column"],
  },
  {
    name: "implicit conversion against schema type",
    sql: "SELECT o.id FROM orders o WHERE o.total_cents = '100' ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["implicit-conversion"],
  },
  {
    name: "ungrouped column beside aggregate",
    sql: "SELECT c.name, count(*) AS n FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.segment ORDER BY n LIMIT 10",
    useSchema: true, expectedRisks: ["ungrouped-column"],
  },
  {
    name: "aggregate in where",
    sql: "SELECT c.id FROM customers c WHERE count(*) > 2 ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["aggregate-in-where"],
  },
  {
    name: "window without order",
    sql: "SELECT c.name, row_number() OVER () AS rn FROM customers c ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["window-whole-result", "window-without-order"],
  },
  {
    name: "union dedupes",
    sql: "SELECT id FROM customers UNION SELECT id FROM orders ORDER BY id LIMIT 10",
    useSchema: true, expectedRisks: ["union-dedupes"],
  },
  {
    name: "or chain and range rewrites",
    sql: "SELECT o.id FROM orders o WHERE (o.status = 'paid' OR o.status = 'shipped') AND o.total_cents >= 100 AND o.total_cents <= 500 ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: [],
    expectedSuggestions: ["or-to-in", "range-to-between"],
  },
  {
    name: "redundant distinct over group by",
    sql: "SELECT DISTINCT status FROM orders GROUP BY status ORDER BY status LIMIT 10",
    useSchema: true, expectedRisks: [],
    expectedSuggestions: ["drop-redundant-distinct"],
  },
  {
    name: "limit without order",
    sql: "SELECT id FROM orders LIMIT 10",
    useSchema: true, expectedRisks: ["limit-without-order"],
    expectedSuggestions: ["order-before-limit"],
  },
  {
    name: "leading wildcard like",
    sql: "SELECT c.id FROM customers c WHERE c.name LIKE '%ann%' ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["leading-wildcard-like"],
  },
  {
    name: "scalar correlated subquery",
    sql: "SELECT c.name, (SELECT max(o.total_cents) FROM orders o WHERE o.customer_id = c.id) AS biggest FROM customers c ORDER BY c.id LIMIT 10",
    useSchema: true, expectedRisks: ["correlated-subquery", "scalar-subquery"],
  },
  {
    name: "aggregate fanout across one to many",
    sql: "SELECT o.id, sum(o.total_cents) AS revenue FROM orders o JOIN order_items i ON i.order_id = o.id GROUP BY o.id ORDER BY o.id LIMIT 10",
    useSchema: true, expectedRisks: ["aggregate-fanout"],
  },
  {
    name: "recursive cte",
    sql: "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 5) SELECT n FROM nums ORDER BY n LIMIT 10",
    useSchema: true, expectedRisks: ["recursive-cte"],
  },
  {
    name: "case between and cast parse clean",
    sql: "SELECT o.id, CASE WHEN o.total_cents >= 10000 THEN 'large' ELSE 'small' END AS size FROM orders o WHERE o.placed_at BETWEEN '2026-01-01' AND '2026-02-01' AND o.status IN ('paid', 'shipped') ORDER BY o.id LIMIT 25",
    useSchema: true, expectedRisks: [],
  },
  {
    name: "no schema still flags shape risks",
    sql: "SELECT * FROM mystery_table",
    useSchema: false, expectedRisks: ["select-star", "unbounded-result"],
  },
  {
    name: "insert refused as unsupported",
    sql: "INSERT INTO orders (id) VALUES (1)",
    useSchema: true, refusal: "unsupported",
  },
  {
    name: "delete refused as unsupported",
    sql: "DELETE FROM orders WHERE id = 1",
    useSchema: true, refusal: "unsupported",
  },
  {
    name: "pivot refused as unsupported",
    sql: "SELECT status FROM orders PIVOT (count(*) FOR status IN ('paid'))",
    useSchema: true, refusal: "unsupported",
  },
  {
    name: "unterminated string refused as invalid",
    sql: "SELECT id FROM orders WHERE status = 'paid",
    useSchema: true, refusal: "invalid",
  },
  {
    name: "second statement refused",
    sql: "SELECT id FROM orders; DROP TABLE orders",
    useSchema: true, refusal: "unsupported",
  },
];

export interface EvalResult {
  total: number;
  passed: number;
  failures: { name: string; detail: string }[];
  riskExactRate: number;
  refusalRate: number;
}

export function runEvaluation(): EvalResult {
  const failures: { name: string; detail: string }[] = [];
  let riskCases = 0;
  let riskExact = 0;
  let refusalCases = 0;
  let refusalExact = 0;

  for (const testCase of EVAL_CASES) {
    const schema = testCase.useSchema ? SAMPLE_SCHEMA : null;
    if (testCase.refusal) {
      refusalCases += 1;
      try {
        analyzeSql(testCase.sql, schema);
        failures.push({ name: testCase.name, detail: "expected a refusal but the query was explained" });
      } catch (error) {
        if (error instanceof SqlRefusal && error.kind === testCase.refusal) {
          refusalExact += 1;
        } else {
          failures.push({
            name: testCase.name,
            detail: `expected ${testCase.refusal} refusal, got ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      continue;
    }
    riskCases += 1;
    try {
      const analysis = analyzeSql(testCase.sql, schema);
      const actual = [...new Set(analysis.risks.map((r) => r.id))].sort();
      const expected = [...(testCase.expectedRisks ?? [])].sort();
      const risksMatch = JSON.stringify(actual) === JSON.stringify(expected);
      if (risksMatch) riskExact += 1;
      else {
        failures.push({
          name: testCase.name,
          detail: `expected risks ${expected.join(", ") || "none"}, got ${actual.join(", ") || "none"}`,
        });
        continue;
      }
      const suggestionIds = new Set(analysis.rewrites.suggestions.map((s) => s.id));
      const missing = (testCase.expectedSuggestions ?? []).filter((id) => !suggestionIds.has(id));
      if (missing.length > 0) {
        failures.push({ name: testCase.name, detail: `missing suggestions ${missing.join(", ")}` });
        continue;
      }
      if (testCase.summaryIncludes && !analysis.explanation.summary.includes(testCase.summaryIncludes)) {
        failures.push({
          name: testCase.name,
          detail: `summary does not include ${JSON.stringify(testCase.summaryIncludes)}: ${analysis.explanation.summary}`,
        });
      }
    } catch (error) {
      failures.push({
        name: testCase.name,
        detail: `unexpected refusal: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return {
    total: EVAL_CASES.length,
    passed: EVAL_CASES.length - failures.length,
    failures,
    riskExactRate: riskCases === 0 ? 1 : riskExact / riskCases,
    refusalRate: refusalCases === 0 ? 1 : refusalExact / refusalCases,
  };
}

export function renderEvaluation(result: EvalResult): string {
  const lines: string[] = [];
  lines.push(`Evaluation: ${result.passed} of ${result.total} labeled cases passed.`);
  lines.push(`Exact risk set rate: ${result.riskExactRate.toFixed(3)}`);
  lines.push(`Refusal kind rate: ${result.refusalRate.toFixed(3)}`);
  for (const failure of result.failures) {
    lines.push(`FAIL ${failure.name}: ${failure.detail}`);
  }
  lines.push(result.failures.length === 0 ? "Gates: pass." : "Gates: fail.");
  return lines.join("\n");
}
