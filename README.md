# sqlplain

Plain language SQL explanation with clause cards, risk flags, and safe
rewrite suggestions. Paste a SELECT query and get back what rows it
returns and why, which parts can bite in review, and which fixes are
safe to apply mechanically versus which need the author to decide.

Live demo: https://mekala27-45.github.io/sqlplain/

Try the ROLLUP and CUBE presets with the same two keys. The first gives
three grouping sets and the second gives four. The browser uses the CLI
parser and checks SQL locally without sending it to a database. Enable
the sample schema only for queries against the example store.

After changing the analyzer, run `node scripts/build-demo.mjs` with Node 24
and commit the regenerated modules in `docs/engine`. Run `node --test`
to compare browser reports and refusals against the CLI evaluation cases.
Serve `docs/` over HTTP to preview the ES modules locally.

## Why this exists

Query review usually fails in predictable places. A comma join loses its
linking predicate during a filter edit and turns into a cartesian
product. A LEFT JOIN gets a WHERE condition on the nullable side and
quietly becomes an inner join. Someone writes `= NULL`, or `NOT IN` over
a column that can hold NULL, and the query returns nothing without
erroring. A dashboard query ships with no LIMIT and grows with the
table. sqlplain reads the query the way a careful reviewer does, names
each of those shapes with the evidence in the text, and explains every
clause in plain language next to the SQL it came from.

It never connects to a database and never runs the query. The input is
read, parsed, and judged on shape, plus an optional schema document
when column types and relationships matter.

## What it understands

- SELECT with DISTINCT, expressions, CASE, CAST and `::` casts,
  EXTRACT, parameters in `?`, `$1`, and `:name` styles
- INNER, LEFT, RIGHT, FULL, CROSS, and comma joins with ON or USING
- Subqueries in FROM, IN, EXISTS, and scalar positions, with
  correlation detection
- Common table expressions, including recursive ones
- Aggregates with GROUP BY and HAVING, window functions with
  PARTITION BY, ORDER BY, frames, and named WINDOW definitions
- ROLLUP, CUBE, GROUPING SETS, composite rollup keys and grand totals
- UNION, INTERSECT, and EXCEPT, with trailing ORDER BY and LIMIT
  applied to the combined result
- Quoted identifiers, string escapes, and comments

Anything outside that subset is refused by name. INSERT, UPDATE,
DELETE, and schema changes are refused as unsupported rather than half
explained, and malformed SQL is refused with a line and column.

## Review subtotals

```sql
SELECT status, customer_id, GROUPING(customer_id) AS subtotal,
       SUM(total_cents) AS total
FROM orders
GROUP BY ROLLUP(status, customer_id)
```

This query groups orders by status and customer, then by status alone,
and finally across all orders. The report counts three grouping sets.
The number of rows depends on the data. A customer ID of NULL could come
from an order or a subtotal. The `subtotal` flag is 1 when the grouping
set omits the customer ID, including on the grand total.

Write `GROUP BY GROUPING SETS ((status, customer_id), (status), ())`
for those same three levels. Use `GROUP BY status, ROLLUP(customer_id)`
to keep status in every group and omit the overall total. SQLPlain keeps
repeated sets and preserves SELECT DISTINCT because two levels can
produce identical values.

Use `GROUP BY CUBE(status, customer_id)` for all four combinations.
Compared with the rollup above, this adds totals per customer across
all statuses. A tuple counts as one unit, so `CUBE((country, city), year)`
also gives four sets. Country and city always appear or disappear together.

Grouping checks compare parsed expressions. With `FROM orders o`,
`GROUPING(LOWER(o.status))` matches `CUBE(lower(status))` when the
column resolves to that source. String literals keep their case, so
`status = 'PAID'` and `status = 'paid'` are different keys. This check
does not infer equivalent expressions from database collations or algebra.

## Risk flags

High severity means wrong rows or a runaway scan: cartesian joins,
missing join predicates, `= NULL` comparisons, NOT IN over a list
containing NULL, ambiguous or unknown columns, aggregates in WHERE,
ungrouped columns beside aggregates, set operation column mismatch.

Medium severity covers the classic review catches: SELECT *, unbounded
results, LIMIT or OFFSET without ORDER BY, left joins filtered in
WHERE, functions and casts wrapping filtered columns, leading wildcard
LIKE, NOT IN over a subquery, implicit type conversion, window
functions with no ordering, correlated subqueries, and aggregate fanout
across a one to many join.

Low and info flags cover implicit comma joins, large limits, DISTINCT
papering over join duplicates, plain UNION dedupe cost, unused common
table expressions, and whole result windows. Every flag carries the
evidence text, why it matters, and the fix.

A risk score from 0 to 100 summarizes the findings, weighted by
severity. It is a review triage number, not a performance prediction.

Column checks include `ORDER BY`. A bare sort key can refer to an explicit
output alias. A qualified key such as `o.placed_at` is checked against
the input table when its columns are known. For a combined result such
as `UNION ALL`, the reviewer checks simple names only when all branches
have explicit output names. It accepts a name from any branch because
engines differ on which aliases they allow.

## Safe rewrites versus advisory suggestions

The TypeScript analyzer can collapse equality chains on one column into
IN lists, combine inclusive ranges into BETWEEN and move a linking
predicate to an explicit join. Review the rendered SQL in your dialect.

Changing `price = NULL` to `price IS NULL` changes which rows qualify.
The analyzer suggests that change without applying it. Literal casts and
case or whitespace transformations also stay advisory because the database
can use different precision, collation and trimming rules.

The analyzer withholds a full rewrite when the query contains quoted
identifiers, parameters, intervals, concatenation or numbers that
could change type or precision. It also keeps edits advisory if rendering
would drop a comment, hint or three-part name, or change the text that
supplies a result column name. For example, SQLite can label an expression
`a+1` and `a + 1` differently. Give the expression an explicit alias
such as `a+1 AS total` to keep the name stable across formatting changes.

A `NATURAL JOIN` is refused because guessing the shared columns can
change the result.

Advisory suggestions need intent only the author has, so they are
reported with a snippet and never applied: adding a LIMIT, expanding a
star against the schema, NOT IN to NOT EXISTS, moving a left join
filter into ON, adding a missing join predicate, replacing a function
filter with a range, and ordering before limiting.

## Schema awareness

Pass a JSON schema to unlock column resolution, ambiguous and unknown
column checks, literal type comparison, primary key grouping rules, and
aggregate fanout detection across declared relationships:

```json
{
  "tables": {
    "customers": {
      "columns": { "id": "bigint", "email": "text" },
      "primaryKey": ["id"],
      "expressionIndexes": [
        { "column": "email", "function": "lower" },
        { "column": "id", "cast": "TEXT" }
      ]
    },
    "orders": {
      "columns": {
        "id": { "type": "bigint", "nullable": false },
        "customer_id": "bigint",
        "status": "text",
        "total_cents": "bigint"
      },
      "primaryKey": ["id"]
    }
  },
  "relationships": [
    { "from": "orders.customer_id", "to": "customers.id", "cardinality": "many-to-one" }
  ]
}
```

Without a schema, shape risks still fire and type dependent checks stay
quiet instead of guessing. An invalid schema is refused with the exact
problem named.

### Expression indexes

Declare an existing, unconditional expression index alongside `columns`.
Each entry names one column and either a unary function or a cast target.
With the example above, this lookup avoids the generic function warning.

```sql
SELECT c.id FROM customers c WHERE lower(c.email) = 'a@example.test'
```

The TypeScript analyzer checks direct `WHERE` comparisons (`=`, `<`, `<=`,
`>`, `>=`) against a non-null literal or parameter on either side. Each
branch of `AND` or `OR` is checked separately. The column must resolve to
one base table. Function names ignore case. Cast targets keep their
case and size, so `CAST(id AS TEXT)` matches here and `CAST(id AS text)`
and `CAST(id AS VARCHAR)` still trigger a warning.

Warnings stay for nested calls such as `trim(lower(email))`, ambiguous
columns, quoted identifiers, schema-qualified sources, `LIKE`, `NOT`,
join conditions and `HAVING`. A declaration only affects the matching
function or cast warning and its associated advice.

## Run it

Requires Node 22 or newer. There are no dependencies to install; the
TypeScript sources run directly.

```bash
node src/cli.ts demo
node src/cli.ts eval
node src/cli.ts explain examples/risky.sql --schema examples/schema.json
node src/cli.ts explain examples/clean.sql --schema examples/schema.json --format markdown
node src/cli.ts explain --sql "SELECT id FROM orders LIMIT 10"
echo "SELECT id FROM orders" | node src/cli.ts explain
```

Exit codes: 0 explained, 1 usage or file error, 2 query refused, 3
high severity risk found under `--strict`, which makes the strict mode
usable as a review gate in a script.

Both commands read SQL files and JSON schemas as UTF-8. Standard input
for `explain` follows the same rule. A leading BOM is accepted on these
inputs and on inline SQL. Malformed bytes or a missing option value
return exit code 1.

## Review a directory

Run `corpus` to triage one SELECT per file, including queries in
subdirectories. Run `explain` on an individual file to see the full
clause breakdown, evidence and suggested edits.

```bash
node src/cli.ts corpus examples --schema examples/schema.json
node src/cli.ts corpus examples --format json --strict
node src/cli.ts explain examples/risky.sql --schema examples/schema.json
```

The report shows the lowest scores first. Each query starts at 100
and loses points for findings. Equal scores sort by relative path in
UTF-16 code unit order. Refused and unreadable files appear after the
ranked queries, without a fabricated score. Each file contributes at
most one to the high-risk count, even if several rules fire.

The scanner reads regular UTF-8 `.sql` files, including `.SQL`, and
skips symbolic links. Reports include relative paths and rule IDs.
They omit SQL text, literals and parser messages. File names remain
visible, so choose the audience for your report accordingly.

The command finishes the scan before choosing an exit code. An empty
scan, file error or unreadable directory returns 1. Otherwise, any
refused query returns 2. With `--strict`, any high-severity finding
then returns 3. All other completed scans return 0.

## Verify

```bash
node --test
node src/cli.ts eval
```

The evaluation set holds 38 labeled cases. Each one pins the exact set
of risk identifiers, so a rule that starts over firing or goes quiet
fails loudly. Refusal cases pin whether the query was unsupported or
malformed, because those need different responses from the author.

Result comparisons run fixed synthetic queries against an in-memory
SQLite database in the test suite. Only the tests execute those
examples. The reviewer never executes the SQL you supply.

## Architecture

- `src/tokenizer.ts` strips comments, tracks spans, and refuses
  unterminated strings and comments with positions.
- `src/parser.ts` is a recursive descent parser for the SELECT subset.
  Unsupported clauses and statements are refused by name.
- `src/ast.ts` holds the tree types and the canonical SQL renderer
  that rewrites are rendered through.
- `src/scope.ts` resolves aliases, common table expressions, and
  subquery shapes so column checks know what is in scope.
- `src/explain.ts` builds the plain language summary and clause cards.
- `src/risks.ts` holds every risk rule with its evidence and fix.
- `src/rewrite.ts` applies safe rewrites to a cloned tree and collects
  advisory suggestions separately.
- `src/schema.ts` validates the optional schema document.
- `src/evaluate.ts` runs the labeled cases as a gate.
- `src/corpus.ts` ranks directory results and records unreviewed files.
- `src/cli.ts` wires demo, eval, explain and corpus commands.

More detail in [docs/architecture.md](docs/architecture.md).

## Limits

- Grouping operations nested inside other grouping operations
  are outside the supported subset. The analyzer counts grouping sets
  without checking an engine's limit on how many it can execute.
- One SELECT statement at a time. Dialect specific syntax such as
  PIVOT, QUALIFY, LATERAL, table functions, and aggregate FILTER is
  refused rather than approximated.
- Index declarations come from your schema. SQLPlain never reads a live
  catalog, statistics or execution plans. Check your database plan to
  confirm index use, especially with custom collations or partial indexes.
- Column checks need a schema. Without one, unknown names pass quietly
  and only shape risks fire.
- The risk score weights severity classes. It does not estimate rows,
  cost, or latency.
