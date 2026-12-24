# Architecture

sqlplain is a read only query reviewer. The pipeline is linear and each
stage has one job, which keeps refusal behavior predictable: a query is
either explained completely or refused with a named reason.

## Pipeline

1. Tokenizer. Comments are stripped here so they can never smuggle a
   second statement past the parser. Every token carries a span, and
   unterminated strings, quoted identifiers, and block comments are
   refused with a line and column.
2. Parser. Recursive descent over the SELECT subset: common table
   expressions, joins, subqueries, aggregates, window functions, set
   operations, and the expression grammar those clauses carry.
   Statement starters outside SELECT and clauses such as PIVOT,
   QUALIFY, and LATERAL are refused by name. ORDER BY and LIMIT written
   after a set operation are hoisted onto the combined result, matching
   engine semantics.
3. Scope resolution. Each select core gets a scope mapping aliases to
   schema tables, common table expressions, or subquery output shapes.
   Correlated references resolve against outer scopes instead of being
   reported as unknown columns.
4. Explanation. A plain language summary answers what rows come back
   and why. Clause cards keep each claim next to the SQL it came from,
   including the NULL behavior of WHERE and the difference between
   WHERE and HAVING.
5. Risk rules. Each rule emits an identifier, severity, scope, clause,
   evidence text, explanation, and fix. Rules that need types or
   relationships only fire when a schema is supplied.
6. Rewrites. Safe transforms run on a cloned tree and render through
   the canonical SQL renderer, so a rewrite is structural rather than
   textual. Advisory suggestions are collected separately and never
   applied.

## Decisions and tradeoffs

Grouping sets stay compact. A rollup stores a list of units. A composite
unit such as `(country, city)` drops both keys in one step. An explicit
set list stores each alternative, including repeated and empty ones.
The explanation multiplies the choice counts without generating their
Cartesian product. The scope checker visits the expressions as written.
Only primary keys present in every grouping set can determine other
fields in a subtotal. Rewrites preserve each unit and its position.

Refusal over approximation. A partial explanation of a statement the
parser does not fully understand would teach the wrong mental model.
Naming the unsupported construct lets the author simplify the query or
review it by hand.

No database connection. Shape review catches the mistakes that survive
testing because they return plausible rows. Plan and statistics review
is a different tool with different inputs, and mixing the two would
make every result depend on environment state.

Schema as a document. Column types, primary keys, expression indexes
and relationships arrive as JSON the caller owns. The risk checker
resolves each eligible WHERE operand to a base column and records the
matching AST node. A match in one comparison cannot silence a nested
call or a different table's filter elsewhere in the same query.

Exact set evaluation. Labeled cases pin the full risk identifier set,
not just the presence of one flag. Over firing is treated as a failure
on par with missing a risk, because noisy review tools get ignored.

Safe versus advisory rewrites. Only structural changes with matching
operands are candidates for automatic application. For example,
replacing a NULL comparison with a null test changes three-valued
logic, so the suggestion stays advisory even when another predicate
can be simplified. The renderer also checks the original tokens for
values or identifiers the parsed tree cannot reproduce faithfully.
If it cannot preserve them, the whole query stays unchanged.

## Security and privacy notes

The query text is treated as data. It is never executed, interpolated
into another statement, or sent anywhere. The demo page runs entirely
in the browser with sample queries and no external assets. Reports
echo the query the caller supplied, so callers should treat report
output with the same care as the query itself when literals carry
sensitive values.
