// Recursive descent parser for SELECT queries: common table expressions,
// joins, subqueries, aggregates, window functions, set operations, and
// the expression grammar those clauses carry. Anything outside that
// subset is refused by name. A refused query is never half explained,
// because a partial explanation of a write statement would be worse
// than no explanation at all.

import type {
  Cte, Expr, FromClause, GroupItem, JoinClause, JoinType, OrderItem, Query,
  SelectCore, SelectItem, TableRef, WindowDef,
} from "./ast.ts";
import { SqlRefusal, tokenize, unquoteIdentifier, unquoteString, UNSUPPORTED_STARTERS } from "./tokenizer.ts";
import type { Token } from "./tokenizer.ts";

// Words that can never be a bare alias. If one shows up where an alias
// could sit, it belongs to the next clause instead.
const NOT_ALIAS = new Set([
  "FROM", "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "JOIN",
  "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "ON", "USING", "UNION",
  "INTERSECT", "EXCEPT", "WINDOW", "FETCH", "INTO", "FOR", "PIVOT",
  "LATERAL", "TABLESAMPLE", "QUALIFY", "RETURNING",
]);

// Clause starters sqlplain names in refusals rather than misparsing.
const UNSUPPORTED_CLAUSES = new Set([
  "INTO", "FOR", "PIVOT", "UNPIVOT", "LATERAL", "TABLESAMPLE", "QUALIFY",
  "RETURNING", "CONNECT", "MODEL", "MATCH_RECOGNIZE", "NATURAL",
]);

class Parser {
  private tokens: Token[];
  private pos = 0;

  constructor(sql: string) {
    this.tokens = tokenize(sql);
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const tok = this.tokens[this.pos];
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  private atKeyword(word: string): boolean {
    const tok = this.peek();
    return tok.kind === "keyword" && tok.upper === word;
  }

  private eatKeyword(word: string): boolean {
    if (this.atKeyword(word)) {
      this.next();
      return true;
    }
    return false;
  }

  private expectKeyword(word: string): Token {
    if (!this.atKeyword(word)) this.fail(`Expected ${word} but found ${this.describe(this.peek())}.`);
    return this.next();
  }

  private atPunct(text: string): boolean {
    const tok = this.peek();
    return tok.kind === "punct" && tok.text === text;
  }

  private eatPunct(text: string): boolean {
    if (this.atPunct(text)) {
      this.next();
      return true;
    }
    return false;
  }

  private expectPunct(text: string): void {
    if (!this.eatPunct(text)) this.fail(`Expected ${JSON.stringify(text)} but found ${this.describe(this.peek())}.`);
  }

  private describe(tok: Token): string {
    if (tok.kind === "eof") return "end of input";
    return JSON.stringify(tok.text);
  }

  private fail(message: string): never {
    throw new SqlRefusal("invalid", message, this.peek().span);
  }

  private refuse(message: string): never {
    throw new SqlRefusal("unsupported", message, this.peek().span);
  }

  // An identifier in a position where keywords that double as column
  // names in real schemas (status, order, name) must still work. Only
  // structural keywords are rejected here.
  private parseName(what: string): string {
    const tok = this.peek();
    if (tok.kind === "identifier") {
      this.next();
      return tok.text;
    }
    if (tok.kind === "quotedIdentifier") {
      this.next();
      return unquoteIdentifier(tok.text);
    }
    if (tok.kind === "keyword" && !NOT_ALIAS.has(tok.upper) && !UNSUPPORTED_STARTERS.has(tok.upper)) {
      this.next();
      return tok.text;
    }
    this.fail(`Expected ${what} but found ${this.describe(tok)}.`);
  }

  private parseOptionalAlias(): string | null {
    if (this.eatKeyword("AS")) return this.parseName("an alias after AS");
    const tok = this.peek();
    if (tok.kind === "identifier" || tok.kind === "quotedIdentifier") {
      if (tok.kind === "identifier"
        && (NOT_ALIAS.has(tok.upper) || UNSUPPORTED_CLAUSES.has(tok.upper))) {
        return null;
      }
      this.next();
      return tok.kind === "quotedIdentifier" ? unquoteIdentifier(tok.text) : tok.text;
    }
    if (tok.kind === "keyword" && !NOT_ALIAS.has(tok.upper) && !UNSUPPORTED_STARTERS.has(tok.upper)
      && !["AND", "OR", "WHEN", "THEN", "ELSE", "END", "ASC", "DESC"].includes(tok.upper)) {
      this.next();
      return tok.text;
    }
    return null;
  }

  parseStatement(): Query {
    const first = this.peek();
    if (first.kind === "eof") this.fail("Empty query. Nothing to explain.");
    if (first.kind === "keyword" && UNSUPPORTED_STARTERS.has(first.upper)) {
      this.refuse(
        `${first.upper} statements are not explained. sqlplain reads SELECT queries only, ` +
        "so a write or schema change is refused instead of guessed at.",
      );
    }
    const query = this.parseQuery();
    this.eatPunct(";");
    if (this.peek().kind !== "eof") {
      const tok = this.peek();
      if (tok.kind === "keyword" && UNSUPPORTED_STARTERS.has(tok.upper)) {
        this.refuse("Only one SELECT statement at a time. A second statement follows the first.");
      }
      if (UNSUPPORTED_CLAUSES.has(tok.upper) || NOT_ALIAS.has(tok.upper)) {
        this.refuse(`The ${tok.upper} clause is outside the supported SELECT subset.`);
      }
      this.fail(`Unexpected ${this.describe(tok)} after the end of the query.`);
    }
    return query;
  }

  parseQuery(): Query {
    const ctes: Cte[] = [];
    let recursive = false;
    if (this.eatKeyword("WITH")) {
      recursive = this.eatKeyword("RECURSIVE");
      for (;;) {
        const name = this.parseName("a common table expression name");
        let columns: string[] | null = null;
        if (this.eatPunct("(")) {
          columns = [this.parseName("a column name")];
          while (this.eatPunct(",")) columns.push(this.parseName("a column name"));
          this.expectPunct(")");
        }
        this.expectKeyword("AS");
        this.expectPunct("(");
        const inner = this.parseQuery();
        this.expectPunct(")");
        ctes.push({ name, columns, query: inner });
        if (!this.eatPunct(",")) break;
      }
    }
    if (!this.atKeyword("SELECT")) {
      const tok = this.peek();
      if (tok.kind === "keyword" && UNSUPPORTED_STARTERS.has(tok.upper)) {
        this.refuse(`${tok.upper} is not a SELECT query and is not explained.`);
      }
      this.fail(`Expected SELECT but found ${this.describe(tok)}.`);
    }
    const core = this.parseSelectCore();

    let setOp: Query["setOp"] = null;
    for (const op of ["UNION", "INTERSECT", "EXCEPT"] as const) {
      if (this.atKeyword(op)) {
        this.next();
        const all = this.eatKeyword("ALL");
        if (!all) this.eatKeyword("DISTINCT");
        const right = this.parseQuery();
        setOp = { op: op.toLowerCase() as "union" | "intersect" | "except", all, right };
        break;
      }
    }

    let orderBy = this.parseOrderByClause();
    // ORDER BY and LIMIT written after a set operation belong to the
    // combined result. The recursive branch parse may have claimed
    // them, so hoist them back to this level.
    if (setOp && orderBy.length === 0 && setOp.right.orderBy.length > 0) {
      orderBy = setOp.right.orderBy;
      setOp.right.orderBy = [];
    }
    let limit: number | null = null;
    let limitAll = false;
    let offset: number | null = null;
    // LIMIT and OFFSET in either order, plus FETCH FIRST as a synonym.
    for (let round = 0; round < 2; round += 1) {
      if (this.eatKeyword("LIMIT")) {
        if (this.eatKeyword("ALL")) {
          limitAll = true;
        } else {
          limit = this.parseRowCount("LIMIT");
          if (this.eatPunct(",")) {
            // MySQL style LIMIT offset, count.
            offset = limit;
            limit = this.parseRowCount("LIMIT");
          }
        }
      } else if (this.eatKeyword("OFFSET")) {
        offset = this.parseRowCount("OFFSET");
        this.eatKeyword("ROW") || this.eatKeyword("ROWS");
      } else if (this.eatKeyword("FETCH")) {
        this.eatKeyword("FIRST") || this.eatKeyword("NEXT");
        limit = this.parseRowCount("FETCH");
        this.eatKeyword("ROW") || this.eatKeyword("ROWS");
        if (!this.eatKeyword("ONLY")) {
          this.refuse("FETCH with PERCENT or WITH TIES is outside the supported subset.");
        }
      } else {
        break;
      }
    }
    if (setOp && limit === null && !limitAll && setOp.right.limit !== null) {
      limit = setOp.right.limit;
      setOp.right.limit = null;
    }
    if (setOp && offset === null && setOp.right.offset !== null) {
      offset = setOp.right.offset;
      setOp.right.offset = null;
    }
    return { ctes, recursive, core, setOp, orderBy, limit, limitAll, offset };
  }

  private parseRowCount(clause: string): number {
    const tok = this.peek();
    if (tok.kind === "parameter") {
      this.next();
      return -1; // Bound at run time; treated as a limit that exists.
    }
    if (tok.kind !== "number" || !/^\d+$/.test(tok.text)) {
      this.fail(`${clause} needs a whole number of rows but found ${this.describe(tok)}.`);
    }
    this.next();
    return Number(tok.text);
  }

  private parseSelectCore(): SelectCore {
    this.expectKeyword("SELECT");
    let distinct = false;
    if (this.eatKeyword("DISTINCT")) distinct = true;
    else this.eatKeyword("ALL");

    const items: SelectItem[] = [this.parseSelectItem()];
    while (this.eatPunct(",")) items.push(this.parseSelectItem());

    let from: FromClause | null = null;
    if (this.eatKeyword("FROM")) from = this.parseFrom();

    let where: Expr | null = null;
    if (this.eatKeyword("WHERE")) where = this.parseExpr();

    const groupBy: GroupItem[] = [];
    if (this.eatKeyword("GROUP")) {
      this.expectKeyword("BY");
      do {
        groupBy.push(this.parseGroupItem());
      } while (this.eatPunct(","));
    }

    let having: Expr | null = null;
    if (this.eatKeyword("HAVING")) having = this.parseExpr();

    const windows: WindowDef[] = [];
    if (this.eatKeyword("WINDOW")) {
      for (;;) {
        const name = this.parseName("a window name");
        this.expectKeyword("AS");
        this.expectPunct("(");
        const spec = this.parseWindowSpec();
        this.expectPunct(")");
        windows.push({ name, ...spec });
        if (!this.eatPunct(",")) break;
      }
    }

    const tok = this.peek();
    if (UNSUPPORTED_CLAUSES.has(tok.upper)) {
      this.refuse(`The ${tok.upper} clause is outside the supported SELECT subset.`);
    }
    return { distinct, items, from, where, groupBy, having, windows };
  }

  // These are contextual words. A column named rollup or a quoted function
  // is still an ordinary expression outside the grouping syntax.
  private groupingKind(offset = 0): "rollup" | "groupingSets" | null {
    const first = this.peek(offset), second = this.peek(offset + 1);
    if (first.kind !== "identifier") return null;
    if (first.upper === "GROUPING" && second.kind === "identifier" && second.upper === "SETS") {
      return "groupingSets";
    }
    if (second.text !== "(") return null;
    if (first.upper === "CUBE") this.refuse("GROUP BY CUBE is outside the supported subset.");
    return first.upper === "ROLLUP" ? "rollup" : null;
  }

  private parseGroupItem(): GroupItem {
    const kind = this.groupingKind();
    if (!kind) {
      if (this.atPunct("(") && this.peek(1).text === ")") {
        this.next();
        this.next();
        return { kind: "groupingSets", groups: [[]] };
      }
      return this.parseGroupingKey();
    }
    this.next();
    if (kind === "groupingSets") this.next();
    this.expectPunct("(");
    const groups: Expr[][] = [];
    do {
      groups.push(this.parseGroupingUnit(kind === "groupingSets"));
    } while (this.eatPunct(","));
    this.expectPunct(")");
    return { kind, groups };
  }

  private parseGroupingKey(): Expr {
    let offset = 0;
    while (this.peek(offset).text === "(") offset++;
    if (this.groupingKind(offset)) this.refuse("Nested grouping operations are outside the supported subset.");
    const expr = this.parseExpr();
    if (expr.kind === "star") this.fail("Expected a grouping expression instead of *.");
    return expr;
  }

  private parseGroupingUnit(allowEmpty: boolean): Expr[] {
    if (!this.atPunct("(")) return [this.parseGroupingKey()];
    // Let the expression parser handle (a + b) * c and calls with commas.
    // Only () and a top-level comma make this a grouping tuple.
    let depth = 0;
    for (let i = 1; ; i++) {
      const tok = this.peek(i);
      if (tok.kind === "eof") this.fail("Unclosed grouping expression.");
      if (tok.kind !== "punct") continue;
      if (depth === 0 && (tok.text === "," || tok.text === ")")) {
        if (i > 1 && tok.text === ")") return [this.parseGroupingKey()];
        break;
      }
      if (tok.text === "(") depth++;
      if (tok.text === ")") depth--;
    }
    this.expectPunct("(");
    if (allowEmpty && this.eatPunct(")")) return [];
    const keys = [this.parseGroupingKey()];
    while (this.eatPunct(",")) keys.push(this.parseGroupingKey());
    this.expectPunct(")");
    return keys;
  }

  private parseSelectItem(): SelectItem {
    const tok = this.peek();
    if (tok.kind === "operator" && tok.text === "*") {
      this.next();
      return { expr: { kind: "star", table: null, span: tok.span }, alias: null };
    }
    const expr = this.parseExpr();
    const span = { ...tok.span, end: this.tokens[this.pos - 1].span.end };
    const alias = this.parseOptionalAlias();
    return { expr, alias, span };
  }

  private parseFrom(): FromClause {
    const base = this.parseTableRef();
    const joins: JoinClause[] = [];
    for (;;) {
      if (this.eatPunct(",")) {
        joins.push({ type: "comma", table: this.parseTableRef(), on: null, using: null });
        continue;
      }
      let type: JoinType | null = null;
      if (this.eatKeyword("INNER")) type = "inner";
      else if (this.eatKeyword("LEFT")) { this.eatKeyword("OUTER"); type = "left"; }
      else if (this.eatKeyword("RIGHT")) { this.eatKeyword("OUTER"); type = "right"; }
      else if (this.eatKeyword("FULL")) { this.eatKeyword("OUTER"); type = "full"; }
      else if (this.eatKeyword("CROSS")) type = "cross";
      else if (this.atKeyword("JOIN")) type = "inner";
      if (type === null) break;
      this.expectKeyword("JOIN");
      const table = this.parseTableRef();
      let on: Expr | null = null;
      let using: string[] | null = null;
      if (this.eatKeyword("ON")) {
        on = this.parseExpr();
      } else if (this.eatKeyword("USING")) {
        this.expectPunct("(");
        using = [this.parseName("a USING column")];
        while (this.eatPunct(",")) using.push(this.parseName("a USING column"));
        this.expectPunct(")");
      }
      joins.push({ type, table, on, using });
    }
    return { base, joins };
  }

  private parseTableRef(): TableRef {
    const tok = this.peek();
    if (UNSUPPORTED_CLAUSES.has(tok.upper)) {
      this.refuse(`${tok.upper} table references are outside the supported subset.`);
    }
    if (this.eatPunct("(")) {
      if (this.atKeyword("SELECT") || this.atKeyword("WITH")) {
        const query = this.parseQuery();
        this.expectPunct(")");
        const alias = this.parseOptionalAlias();
        if (!alias) {
          this.fail("A subquery in FROM needs an alias so its columns can be referenced.");
        }
        return { kind: "subquery", name: null, alias, query, span: tok.span };
      }
      // Parenthesized join expression: flatten one level.
      const inner = this.parseFrom();
      this.expectPunct(")");
      if (inner.joins.length > 0) {
        this.refuse("Parenthesized join groups are outside the supported subset. Write the joins in sequence.");
      }
      return inner.base;
    }
    // Possibly schema qualified: schema.table.
    let name = this.parseName("a table name");
    while (this.atPunct(".")) {
      this.next();
      name = name + "." + this.parseName("a table name after the dot");
    }
    if (this.atPunct("(")) {
      this.refuse(`Table function ${name}(...) is outside the supported subset.`);
    }
    const alias = this.parseOptionalAlias();
    return { kind: "table", name, alias, query: null, span: tok.span };
  }

  private parseOrderByClause(): OrderItem[] {
    if (!this.eatKeyword("ORDER")) return [];
    this.expectKeyword("BY");
    const items = [this.parseOrderItem()];
    while (this.eatPunct(",")) items.push(this.parseOrderItem());
    return items;
  }

  private parseOrderItem(): OrderItem {
    const expr = this.parseExpr();
    let direction: OrderItem["direction"] = null;
    if (this.eatKeyword("ASC")) direction = "asc";
    else if (this.eatKeyword("DESC")) direction = "desc";
    let nulls: OrderItem["nulls"] = null;
    if (this.eatKeyword("NULLS")) {
      if (this.eatKeyword("FIRST")) nulls = "first";
      else if (this.eatKeyword("LAST")) nulls = "last";
      else this.fail("NULLS must be followed by FIRST or LAST.");
    }
    return { expr, direction, nulls };
  }

  private parseWindowSpec(): { partitionBy: Expr[]; orderBy: OrderItem[]; frame: string | null } {
    const partitionBy: Expr[] = [];
    let orderBy: OrderItem[] = [];
    let frame: string | null = null;
    if (this.eatKeyword("PARTITION")) {
      this.expectKeyword("BY");
      partitionBy.push(this.parseExpr());
      while (this.eatPunct(",")) partitionBy.push(this.parseExpr());
    }
    if (this.atKeyword("ORDER")) orderBy = this.parseOrderByClause();
    if (this.atKeyword("ROWS") || this.atKeyword("RANGE") || this.atKeyword("GROUPS")) {
      const unit = this.next().upper;
      if (this.eatKeyword("BETWEEN")) {
        const low = this.parseFrameBound();
        this.expectKeyword("AND");
        const high = this.parseFrameBound();
        frame = `${unit} BETWEEN ${low} AND ${high}`;
      } else {
        frame = `${unit} ${this.parseFrameBound()}`;
      }
    }
    return { partitionBy, orderBy, frame };
  }

  private parseFrameBound(): string {
    if (this.eatKeyword("UNBOUNDED")) {
      if (this.eatKeyword("PRECEDING")) return "UNBOUNDED PRECEDING";
      if (this.eatKeyword("FOLLOWING")) return "UNBOUNDED FOLLOWING";
      this.fail("UNBOUNDED must be followed by PRECEDING or FOLLOWING.");
    }
    if (this.eatKeyword("CURRENT")) {
      this.expectKeyword("ROW");
      return "CURRENT ROW";
    }
    const tok = this.peek();
    if (tok.kind === "number" || tok.kind === "parameter") {
      this.next();
      if (this.eatKeyword("PRECEDING")) return `${tok.text} PRECEDING`;
      if (this.eatKeyword("FOLLOWING")) return `${tok.text} FOLLOWING`;
      this.fail("A frame offset must be followed by PRECEDING or FOLLOWING.");
    }
    this.fail(`Expected a window frame bound but found ${this.describe(tok)}.`);
  }

  // Expression grammar, lowest precedence first.
  parseExpr(): Expr {
    return this.parseOr();
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.eatKeyword("OR")) {
      const right = this.parseAnd();
      left = { kind: "binary", op: "OR", left, right };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.eatKeyword("AND")) {
      const right = this.parseNot();
      left = { kind: "binary", op: "AND", left, right };
    }
    return left;
  }

  private parseNot(): Expr {
    if (this.eatKeyword("NOT")) {
      return { kind: "unary", op: "NOT", expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): Expr {
    const left = this.parseAdditive();
    const tok = this.peek();

    if (this.eatKeyword("IS")) {
      const negated = this.eatKeyword("NOT");
      if (this.eatKeyword("NULL")) return { kind: "isNull", expr: left, negated };
      if (this.eatKeyword("TRUE")) return { kind: "isBool", expr: left, value: true, negated };
      if (this.eatKeyword("FALSE")) return { kind: "isBool", expr: left, value: false, negated };
      this.fail("IS must be followed by NULL, TRUE, or FALSE.");
    }

    let negated = false;
    if (this.atKeyword("NOT")) {
      const after = this.peek(1);
      if (after.kind === "keyword" && ["IN", "BETWEEN", "LIKE", "ILIKE"].includes(after.upper)) {
        this.next();
        negated = true;
      }
    }
    if (this.eatKeyword("IN")) {
      this.expectPunct("(");
      if (this.atKeyword("SELECT") || this.atKeyword("WITH")) {
        const query = this.parseQuery();
        this.expectPunct(")");
        return { kind: "inSubquery", expr: left, query, negated };
      }
      const items = [this.parseExpr()];
      while (this.eatPunct(",")) items.push(this.parseExpr());
      this.expectPunct(")");
      return { kind: "inList", expr: left, items, negated };
    }
    if (this.eatKeyword("BETWEEN")) {
      const low = this.parseAdditive();
      this.expectKeyword("AND");
      const high = this.parseAdditive();
      return { kind: "between", expr: left, low, high, negated };
    }
    if (this.atKeyword("LIKE") || this.atKeyword("ILIKE")) {
      const op = this.next().upper;
      const right = this.parseAdditive();
      return { kind: "binary", op: negated ? `NOT ${op}` : op, left, right };
    }
    if (negated) this.fail("NOT here must precede IN, BETWEEN, LIKE, or ILIKE.");

    if (tok.kind === "operator" && ["=", "<>", "!=", "<", "<=", ">", ">="].includes(tok.text)) {
      this.next();
      const right = this.parseAdditive();
      return { kind: "binary", op: tok.text === "!=" ? "<>" : tok.text, left, right, span: tok.span };
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    for (;;) {
      const tok = this.peek();
      if (tok.kind === "operator" && (tok.text === "+" || tok.text === "-" || tok.text === "||")) {
        this.next();
        const right = this.parseMultiplicative();
        left = { kind: "binary", op: tok.text, left, right };
      } else {
        return left;
      }
    }
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    for (;;) {
      const tok = this.peek();
      if (tok.kind === "operator" && (tok.text === "*" || tok.text === "/" || tok.text === "%")) {
        this.next();
        const right = this.parseUnary();
        left = { kind: "binary", op: tok.text, left, right };
      } else {
        return left;
      }
    }
  }

  private parseUnary(): Expr {
    const tok = this.peek();
    if (tok.kind === "operator" && (tok.text === "-" || tok.text === "+")) {
      this.next();
      const inner = this.parseUnary();
      if (inner.kind === "literal" && typeof inner.value === "number") {
        const value = tok.text === "-" ? -inner.value : inner.value;
        return { kind: "literal", value, raw: String(value), span: tok.span };
      }
      return { kind: "unary", op: tok.text, expr: inner, span: tok.span };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();
    for (;;) {
      const tok = this.peek();
      if (tok.kind === "operator" && tok.text === "::") {
        this.next();
        const typeName = this.parseTypeName();
        expr = { kind: "cast", expr, typeName, span: tok.span };
        continue;
      }
      if (this.atKeyword("OVER")) {
        this.next();
        if (expr.kind !== "function") {
          this.fail("OVER must follow a function call.");
        }
        if (this.eatPunct("(")) {
          const spec = this.parseWindowSpec();
          this.expectPunct(")");
          expr = { kind: "window", call: expr, ...spec };
        } else {
          const name = this.parseName("a window name after OVER");
          expr = {
            kind: "window", call: expr, partitionBy: [], orderBy: [],
            frame: `WINDOW ${name}`,
          };
        }
        continue;
      }
      return expr;
    }
  }

  private parseTypeName(): string {
    let name = this.parseName("a type name");
    // Multi word types such as double precision and timestamp with time zone.
    for (;;) {
      const tok = this.peek();
      if (tok.kind === "identifier" && ["precision", "varying", "with", "without", "time", "zone"].includes(tok.text.toLowerCase())) {
        name += " " + this.next().text;
      } else {
        break;
      }
    }
    if (this.eatPunct("(")) {
      const sizes: string[] = [];
      const first = this.peek();
      if (first.kind !== "number") this.fail("A type size must be a number.");
      sizes.push(this.next().text);
      if (this.eatPunct(",")) {
        const second = this.peek();
        if (second.kind !== "number") this.fail("A type size must be a number.");
        sizes.push(this.next().text);
      }
      this.expectPunct(")");
      name += `(${sizes.join(", ")})`;
    }
    while (this.atPunct("[")) {
      this.next();
      this.expectPunct("]");
      name += "[]";
    }
    return name;
  }

  private parsePrimary(): Expr {
    const tok = this.peek();

    if (tok.kind === "number") {
      this.next();
      return { kind: "literal", value: Number(tok.text), raw: tok.text, span: tok.span };
    }
    if (tok.kind === "string") {
      this.next();
      return { kind: "literal", value: unquoteString(tok.text), raw: tok.text, span: tok.span };
    }
    if (tok.kind === "parameter") {
      this.next();
      return { kind: "parameter", raw: tok.text, span: tok.span };
    }
    if (this.eatKeyword("NULL")) return { kind: "literal", value: null, raw: "NULL", span: tok.span };
    if (this.eatKeyword("TRUE")) return { kind: "literal", value: true, raw: "TRUE", span: tok.span };
    if (this.eatKeyword("FALSE")) return { kind: "literal", value: false, raw: "FALSE", span: tok.span };
    if (this.eatKeyword("INTERVAL")) {
      const str = this.peek();
      if (str.kind !== "string") this.fail("INTERVAL must be followed by a string literal.");
      this.next();
      return { kind: "literal", value: `interval ${unquoteString(str.text)}`, raw: `INTERVAL ${str.text}`, span: tok.span };
    }
    if (this.eatKeyword("EXISTS")) {
      this.expectPunct("(");
      const query = this.parseQuery();
      this.expectPunct(")");
      return { kind: "exists", query, span: tok.span };
    }
    if (this.eatKeyword("CASE")) {
      let operand: Expr | null = null;
      if (!this.atKeyword("WHEN")) operand = this.parseExpr();
      const whens: { when: Expr; then: Expr }[] = [];
      while (this.eatKeyword("WHEN")) {
        const when = this.parseExpr();
        this.expectKeyword("THEN");
        const then = this.parseExpr();
        whens.push({ when, then });
      }
      if (whens.length === 0) this.fail("CASE needs at least one WHEN.");
      let elseExpr: Expr | null = null;
      if (this.eatKeyword("ELSE")) elseExpr = this.parseExpr();
      this.expectKeyword("END");
      return { kind: "case", operand, whens, elseExpr, span: tok.span };
    }
    if (this.eatKeyword("CAST")) {
      this.expectPunct("(");
      const expr = this.parseExpr();
      this.expectKeyword("AS");
      const typeName = this.parseTypeName();
      this.expectPunct(")");
      return { kind: "cast", expr, typeName, span: tok.span };
    }
    if (this.eatKeyword("EXTRACT")) {
      this.expectPunct("(");
      const field = this.parseName("an EXTRACT field");
      this.expectKeyword("FROM");
      const expr = this.parseExpr();
      this.expectPunct(")");
      return { kind: "extract", field, expr, span: tok.span };
    }
    if (this.eatPunct("(")) {
      if (this.atKeyword("SELECT") || this.atKeyword("WITH")) {
        const query = this.parseQuery();
        this.expectPunct(")");
        return { kind: "scalarSubquery", query, span: tok.span };
      }
      const inner = this.parseExpr();
      if (this.atPunct(",")) {
        this.refuse("Row value comparisons such as (a, b) = (1, 2) are outside the supported subset.");
      }
      this.expectPunct(")");
      return inner;
    }
    if (tok.kind === "operator" && tok.text === "*") {
      this.next();
      return { kind: "star", table: null, span: tok.span };
    }

    // Column reference, qualified column, table star, or function call.
    const nameTok = this.peek();
    const first = this.parseName("a column or function name");
    if (this.atPunct(".")) {
      this.next();
      const second = this.peek();
      if (second.kind === "operator" && second.text === "*") {
        this.next();
        return { kind: "star", table: first, span: nameTok.span };
      }
      const column = this.parseName("a column name after the dot");
      if (this.atPunct(".")) {
        // schema.table.column: keep the last two parts for scope matching.
        this.next();
        const third = this.parseName("a column name after the dot");
        return { kind: "column", table: column, name: third, span: nameTok.span };
      }
      return { kind: "column", table: first, name: column, span: nameTok.span };
    }
    if (this.eatPunct("(")) {
      let distinct = false;
      let star = false;
      const args: Expr[] = [];
      if (this.eatKeyword("DISTINCT")) distinct = true;
      else this.eatKeyword("ALL");
      const argTok = this.peek();
      if (argTok.kind === "operator" && argTok.text === "*") {
        this.next();
        star = true;
      } else if (!this.atPunct(")")) {
        args.push(this.parseExpr());
        while (this.eatPunct(",")) args.push(this.parseExpr());
      }
      this.expectPunct(")");
      // FILTER (WHERE ...) on aggregates is common enough to name.
      if (this.peek().upper === "FILTER") {
        this.refuse("Aggregate FILTER clauses are outside the supported subset.");
      }
      return { kind: "function", name: first, args, distinct, star, span: nameTok.span };
    }
    return { kind: "column", table: null, name: first, span: nameTok.span };
  }
}

export function parseSql(sql: string): Query {
  return new Parser(sql).parseStatement();
}
