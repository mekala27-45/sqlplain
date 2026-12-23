// Tokenizer for the SELECT subset. Every token carries its span so parse
// refusals can point at the exact line and column instead of failing with
// a vague message. Comments are stripped here, which also means a comment
// can never smuggle a second statement past the parser.

import type { Span } from "./ast.ts";

export type TokenKind =
  | "keyword" | "identifier" | "quotedIdentifier" | "number" | "string"
  | "operator" | "punct" | "parameter" | "eof";

export interface Token {
  kind: TokenKind;
  text: string;
  upper: string;
  span: Span;
}

export class SqlRefusal extends Error {
  kind: "unsupported" | "invalid";
  span: Span | null;
  constructor(kind: "unsupported" | "invalid", message: string, span: Span | null = null) {
    super(message);
    this.kind = kind;
    this.span = span;
  }
}

export const KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "GROUP", "BY", "HAVING", "ORDER", "LIMIT",
  "OFFSET", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS",
  "ON", "USING", "AS", "AND", "OR", "NOT", "IN", "IS", "NULL", "TRUE",
  "FALSE", "BETWEEN", "LIKE", "ILIKE", "EXISTS", "CASE", "WHEN", "THEN",
  "ELSE", "END", "CAST", "DISTINCT", "ALL", "WITH", "RECURSIVE", "UNION",
  "INTERSECT", "EXCEPT", "ASC", "DESC", "NULLS", "FIRST", "LAST",
  "OVER", "PARTITION", "WINDOW", "ROWS", "RANGE", "GROUPS", "UNBOUNDED",
  "PRECEDING", "FOLLOWING", "CURRENT", "ROW", "EXTRACT", "INTERVAL",
  "FETCH", "ONLY", "PERCENT", "TIES",
]);

// Statement starters sqlplain refuses outright. Naming them lets the
// refusal say what was seen instead of a generic parse failure.
export const UNSUPPORTED_STARTERS = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "CREATE", "DROP", "ALTER",
  "TRUNCATE", "GRANT", "REVOKE", "COPY", "VACUUM", "ANALYZE", "EXPLAIN",
  "SHOW", "DESCRIBE", "DESC", "SET", "BEGIN", "COMMIT", "ROLLBACK",
  "CALL", "EXECUTE", "PREPARE", "VALUES", "TABLE", "REPLACE", "PRAGMA",
]);

const OPERATORS = ["<=", ">=", "<>", "!=", "||", "::", "=", "<", ">", "+", "-", "*", "/", "%"];

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;

  const span = (start: number, end: number, tokLine: number, tokCol: number): Span => ({
    start, end, line: tokLine, column: tokCol,
  });

  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      lineStart = i;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    const start = i;
    const tokLine = line;
    const tokCol = i - lineStart + 1;

    // Line comment.
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    // Block comment, nestable in some dialects; one level is enough here
    // and an unterminated comment is refused rather than guessed at.
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        throw new SqlRefusal("invalid", "Unterminated block comment.", span(start, sql.length, tokLine, tokCol));
      }
      const body = sql.slice(i, end + 2);
      const newlines = body.split("\n").length - 1;
      if (newlines > 0) {
        line += newlines;
        lineStart = i + body.lastIndexOf("\n") + 1;
      }
      i = end + 2;
      continue;
    }
    // String literal with doubled quote escaping.
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (sql[i] === "\n") {
          line += 1;
          i += 1;
          lineStart = i;
          continue;
        }
        i += 1;
      }
      if (!closed) {
        throw new SqlRefusal("invalid", "Unterminated string literal.", span(start, sql.length, tokLine, tokCol));
      }
      const text = sql.slice(start, i);
      tokens.push({ kind: "string", text, upper: text.toUpperCase(), span: span(start, i, tokLine, tokCol) });
      continue;
    }
    // Quoted identifiers: double quote, backtick, bracket.
    if (ch === '"' || ch === "`" || ch === "[") {
      const closer = ch === "[" ? "]" : ch;
      const end = sql.indexOf(closer, i + 1);
      if (end === -1) {
        throw new SqlRefusal("invalid", "Unterminated quoted identifier.", span(start, sql.length, tokLine, tokCol));
      }
      i = end + 1;
      const text = sql.slice(start, i);
      tokens.push({ kind: "quotedIdentifier", text, upper: text.toUpperCase(), span: span(start, i, tokLine, tokCol) });
      continue;
    }
    // Parameters: ?, $1, :name, @name.
    if (ch === "?") {
      i += 1;
      tokens.push({ kind: "parameter", text: "?", upper: "?", span: span(start, i, tokLine, tokCol) });
      continue;
    }
    if ((ch === "$" || ch === ":" || ch === "@") && /[A-Za-z0-9_]/.test(sql[i + 1] ?? "")) {
      // A lone colon pair is the cast operator, handled below.
      if (!(ch === ":" && sql[i + 1] === ":")) {
        i += 1;
        while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i += 1;
        const text = sql.slice(start, i);
        tokens.push({ kind: "parameter", text, upper: text.toUpperCase(), span: span(start, i, tokLine, tokCol) });
        continue;
      }
    }
    // Numbers, including decimals and exponents.
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      while (i < sql.length && /[0-9]/.test(sql[i])) i += 1;
      if (sql[i] === "." && /[0-9]/.test(sql[i + 1] ?? "")) {
        i += 1;
        while (i < sql.length && /[0-9]/.test(sql[i])) i += 1;
      }
      if ((sql[i] === "e" || sql[i] === "E") && /[0-9+-]/.test(sql[i + 1] ?? "")) {
        i += 1;
        if (sql[i] === "+" || sql[i] === "-") i += 1;
        while (i < sql.length && /[0-9]/.test(sql[i])) i += 1;
      }
      const text = sql.slice(start, i);
      tokens.push({ kind: "number", text, upper: text, span: span(start, i, tokLine, tokCol) });
      continue;
    }
    // Identifiers and keywords.
    if (/[A-Za-z_]/.test(ch)) {
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      const text = sql.slice(start, i);
      const upper = text.toUpperCase();
      tokens.push({
        kind: KEYWORDS.has(upper) || UNSUPPORTED_STARTERS.has(upper) ? "keyword" : "identifier",
        text, upper, span: span(start, i, tokLine, tokCol),
      });
      continue;
    }
    // Punctuation.
    if ("(),.;".includes(ch)) {
      i += 1;
      tokens.push({ kind: "punct", text: ch, upper: ch, span: span(start, i, tokLine, tokCol) });
      continue;
    }
    // Operators, longest first.
    let matched = false;
    for (const op of OPERATORS) {
      if (sql.startsWith(op, i)) {
        i += op.length;
        tokens.push({ kind: "operator", text: op, upper: op, span: span(start, i, tokLine, tokCol) });
        matched = true;
        break;
      }
    }
    if (matched) continue;

    throw new SqlRefusal("invalid", `Unexpected character ${JSON.stringify(ch)}.`, span(start, start + 1, tokLine, tokCol));
  }

  tokens.push({
    kind: "eof", text: "", upper: "",
    span: { start: sql.length, end: sql.length, line, column: sql.length - lineStart + 1 },
  });
  return tokens;
}

export function unquoteIdentifier(text: string): string {
  if (text.startsWith('"') || text.startsWith("`")) return text.slice(1, -1);
  if (text.startsWith("[")) return text.slice(1, -1);
  return text;
}

export function unquoteString(text: string): string {
  return text.slice(1, -1).replace(/''/g, "'");
}
