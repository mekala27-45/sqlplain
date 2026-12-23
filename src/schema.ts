// Optional schema awareness. Without a schema, sqlplain explains shape
// and flags risks that hold for any table. With one, it can also resolve
// columns, spot ambiguous or unknown names, compare literal types
// against column types, and warn when an aggregate can fan out across a
// one to many join. The schema is a plain JSON document the caller owns;
// nothing is fetched from a database.

import { AGGREGATES } from "./ast.ts";
import { SqlRefusal } from "./tokenizer.ts";

export type TypeCategory = "numeric" | "string" | "boolean" | "date" | "timestamp" | "unknown";

export interface ColumnInfo {
  name: string;
  typeName: string;
  category: TypeCategory;
  nullable: boolean;
}

export interface ExpressionIndex {
  column: string;
  kind: "function" | "cast";
  name: string;
}

export interface TableInfo {
  name: string;
  columns: Map<string, ColumnInfo>;
  primaryKey: string[];
  expressionIndexes?: ExpressionIndex[];
}

export interface Relationship {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  // many-to-one means many from rows point at one to row, so joining
  // from the one side to the many side can duplicate one side rows.
  cardinality: "many-to-one" | "one-to-one";
}

export interface Schema {
  tables: Map<string, TableInfo>;
  relationships: Relationship[];
}

export function typeCategory(typeName: string): TypeCategory {
  const t = typeName.toLowerCase().replace(/\(.*\)/, "").trim();
  if (["int", "integer", "bigint", "smallint", "tinyint", "serial", "bigserial",
    "decimal", "numeric", "float", "double", "double precision", "real", "money"].includes(t)) {
    return "numeric";
  }
  if (["varchar", "char", "text", "character", "character varying", "uuid", "citext", "name"].includes(t)) {
    return "string";
  }
  if (["bool", "boolean"].includes(t)) return "boolean";
  if (t === "date") return "date";
  if (t.startsWith("timestamp") || t === "datetime" || t === "time") return "timestamp";
  return "unknown";
}

function fail(message: string): never {
  throw new SqlRefusal("invalid", `Schema refused: ${message}`);
}

function parseColumn(table: string, name: string, raw: unknown): ColumnInfo {
  if (typeof raw === "string") {
    return { name, typeName: raw, category: typeCategory(raw), nullable: true };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const typeName = typeof obj.type === "string" ? obj.type : "unknown";
    return {
      name,
      typeName,
      category: typeCategory(typeName),
      nullable: obj.nullable !== false,
    };
  }
  fail(`column ${table}.${name} must be a type string or an object with a type.`);
}

// Keep type spelling, including case and size. For instance, SQLite
// can distinguish CAST(id AS TEXT) from CAST(id AS text) in an index.
export function castSignature(name: string): string {
  return name.trim().replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1");
}

function parseIndexes(table: string, columns: Map<string, ColumnInfo>, raw: unknown): ExpressionIndex[] {
  if (!Array.isArray(raw)) fail(`${table}.expressionIndexes must be an array.`);
  return raw.map((entry, i): ExpressionIndex => {
    const path = `${table}.expressionIndexes[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).length !== 2 || typeof entry.column !== "string") {
      fail(path + " needs a column and exactly one function or cast.");
    }
    const column = entry.column.toLowerCase();
    if (!column || !columns.has(column)) fail(path + " must reference a declared column.");
    if (typeof entry.function === "string" && /^[a-z_][a-z0-9_]*$/i.test(entry.function)
      && !AGGREGATES.has(entry.function.toLowerCase())) {
      return { column, kind: "function", name: entry.function.toLowerCase() };
    }
    if (typeof entry.cast === "string") {
      const name = castSignature(entry.cast);
      if (/^[a-z_][a-z0-9_]*(?: (?:precision|varying|with|without|time|zone))*(?:\(\d+(?:,\d+)?\))?$/i.test(name)) {
        return { column, kind: "cast", name };
      }
    }
    fail(path + " needs a simple function name or cast target.");
  });
}

// Accepted shape:
// {
//   "tables": {
//     "orders": {
//       "columns": { "id": "bigint", "status": {"type": "text", "nullable": false} },
//       "primaryKey": ["id"]
//     }
//   },
//   "relationships": [
//     {"from": "orders.customer_id", "to": "customers.id", "cardinality": "many-to-one"}
//   ]
// }
// A table may also be given as just its columns object.
export function parseSchema(raw: unknown): Schema {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("the top level must be an object with a tables field.");
  }
  const root = raw as Record<string, unknown>;
  const tablesRaw = root.tables;
  if (!tablesRaw || typeof tablesRaw !== "object" || Array.isArray(tablesRaw)) {
    fail("tables must be an object keyed by table name.");
  }
  const tables = new Map<string, TableInfo>();
  for (const [tableName, tableRaw] of Object.entries(tablesRaw as Record<string, unknown>)) {
    if (!tableRaw || typeof tableRaw !== "object" || Array.isArray(tableRaw)) {
      fail(`table ${tableName} must be an object.`);
    }
    const obj = tableRaw as Record<string, unknown>;
    const columnsRaw = (obj.columns && typeof obj.columns === "object")
      ? obj.columns as Record<string, unknown>
      : obj;
    if (columnsRaw === obj && Array.isArray(obj.expressionIndexes)) {
      fail(`${tableName}.expressionIndexes requires a separate columns object.`);
    }
    const columns = new Map<string, ColumnInfo>();
    for (const [colName, colRaw] of Object.entries(columnsRaw)) {
      if (colName === "primaryKey" && columnsRaw === obj) continue;
      columns.set(colName.toLowerCase(), parseColumn(tableName, colName, colRaw));
    }
    if (columns.size === 0) fail(`table ${tableName} declares no columns.`);
    let primaryKey: string[] = [];
    if (Array.isArray(obj.primaryKey)) {
      primaryKey = obj.primaryKey.map((v) => String(v).toLowerCase());
      for (const key of primaryKey) {
        if (!columns.has(key)) fail(`primary key column ${tableName}.${key} is not declared.`);
      }
    }
    const table: TableInfo = { name: tableName.toLowerCase(), columns, primaryKey };
    if (columnsRaw !== obj && obj.expressionIndexes !== undefined) {
      table.expressionIndexes = parseIndexes(tableName, columns, obj.expressionIndexes);
    }
    tables.set(table.name, table);
  }
  if (tables.size === 0) fail("no tables declared.");

  const relationships: Relationship[] = [];
  if (root.relationships !== undefined) {
    if (!Array.isArray(root.relationships)) fail("relationships must be an array.");
    for (const entry of root.relationships) {
      if (!entry || typeof entry !== "object") fail("each relationship must be an object.");
      const rel = entry as Record<string, unknown>;
      const from = String(rel.from ?? "");
      const to = String(rel.to ?? "");
      const fromParts = from.split(".");
      const toParts = to.split(".");
      if (fromParts.length !== 2 || toParts.length !== 2) {
        fail(`relationship endpoints must look like table.column, got ${from} and ${to}.`);
      }
      const cardinality = rel.cardinality === "one-to-one" ? "one-to-one" : "many-to-one";
      relationships.push({
        fromTable: fromParts[0].toLowerCase(),
        fromColumn: fromParts[1].toLowerCase(),
        toTable: toParts[0].toLowerCase(),
        toColumn: toParts[1].toLowerCase(),
        cardinality,
      });
    }
  }
  return { tables, relationships };
}

export function parseSchemaJson(text: string): Schema {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail("the schema file is not valid JSON.");
  }
  return parseSchema(raw);
}

// The sample schema behind the demo, the examples, and the evaluation
// cases. Small on purpose: four tables carry every risk class.
export const SAMPLE_SCHEMA: Schema = parseSchema({
  tables: {
    customers: {
      columns: {
        id: { type: "bigint", nullable: false },
        name: "text",
        email: "text",
        segment: "text",
        created_at: "timestamp",
      },
      primaryKey: ["id"],
    },
    orders: {
      columns: {
        id: { type: "bigint", nullable: false },
        customer_id: "bigint",
        status: "text",
        total_cents: "bigint",
        placed_at: "timestamp",
      },
      primaryKey: ["id"],
    },
    order_items: {
      columns: {
        id: { type: "bigint", nullable: false },
        order_id: "bigint",
        product_id: "bigint",
        quantity: "integer",
        unit_price_cents: "bigint",
      },
      primaryKey: ["id"],
    },
    products: {
      columns: {
        id: { type: "bigint", nullable: false },
        sku: "text",
        title: "text",
        category: "text",
      },
      primaryKey: ["id"],
    },
  },
  relationships: [
    { from: "orders.customer_id", to: "customers.id", cardinality: "many-to-one" },
    { from: "order_items.order_id", to: "orders.id", cardinality: "many-to-one" },
    { from: "order_items.product_id", to: "products.id", cardinality: "many-to-one" },
  ],
});
