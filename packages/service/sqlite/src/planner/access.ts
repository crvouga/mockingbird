import type { Expr, FromItem, IndexedColumn, TableRef } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { ExecutionEnv } from "../executor/env.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr, explicitCollation } from "../expressions/eval.ts";
import { isExpectedFastPathMiss } from "../runtime/catch.ts";
import type { IndexInfo } from "../storage/database-state.ts";
import type { Row, Rowid } from "../storage/row.ts";
import type { Table } from "../storage/table.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { applyAffinity, type SqlValue } from "../types/value.ts";

export interface ConstEquality {
  table: string | null;
  column: string;
  valueExpr: Expr;
}

export function conjunctions(expr: Expr): Expr[] {
  if (expr.type === "binary" && expr.op === "AND") {
    return [...conjunctions(expr.left), ...conjunctions(expr.right)];
  }
  return [expr];
}

function isRowIndependentExpr(expr: Expr): boolean {
  switch (expr.type) {
    case "literal":
    case "null":
    case "parameter":
      return true;
    case "unary":
    case "cast":
    case "collate":
      return isRowIndependentExpr(expr.expr);
    case "binary":
      return isRowIndependentExpr(expr.left) && isRowIndependentExpr(expr.right);
    default:
      return false;
  }
}

export function equalityAgainstConst(expr: Expr): ConstEquality | null {
  if (expr.type !== "binary" || (expr.op !== "=" && expr.op !== "==")) return null;
  // An explicit comparison collation may differ from the table's access path.
  if (explicitCollation(expr.left) || explicitCollation(expr.right)) return null;
  if (expr.left.type === "column" && isRowIndependentExpr(expr.right)) {
    return { table: expr.left.table, column: expr.left.name, valueExpr: expr.right };
  }
  if (expr.right.type === "column" && isRowIndependentExpr(expr.left)) {
    return { table: expr.right.table, column: expr.right.name, valueExpr: expr.left };
  }
  return null;
}

export function equalityAgainstExpr(expr: Expr): { expr: Expr; valueExpr: Expr } | null {
  if (expr.type !== "binary" || (expr.op !== "=" && expr.op !== "==")) return null;
  if (expr.left.type !== "column" && isRowIndependentExpr(expr.right)) {
    return { expr: expr.left, valueExpr: expr.right };
  }
  if (expr.right.type !== "column" && isRowIndependentExpr(expr.left)) {
    return { expr: expr.right, valueExpr: expr.left };
  }
  return null;
}

export function whereFullyCovered(where: Expr, coveredColumns: Set<string>, alias: string, table: Table): boolean {
  const seen = new Set<string>();
  const pk = table.integerPkColumn()?.name.toLowerCase();
  for (const part of conjunctions(where)) {
    const eq = equalityAgainstConst(part);
    if (!eq) return false;
    if (!matchesTable(eq.table, alias, table.name)) return false;
    const col = eq.column.toLowerCase();
    if (!coveredColumns.has(col)) return false;
    // An access path applies one equality per key. Repeated predicates (including
    // aliases of the integer primary key) still need the residual WHERE check.
    const key = isRowidName(col) || col === pk ? "rowid" : col;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function matchesTable(table: string | null, alias: string, _tableName: string): boolean {
  if (table === null) return true;
  const key = table.toLowerCase();
  return key === alias.toLowerCase();
}

function isRowidName(name: string): boolean {
  const key = name.toLowerCase();
  return key === "rowid" || key === "_rowid_" || key === "oid";
}

export interface TableRowLookup {
  table: Table;
  alias: string;
  rows: Row[];
  /** Lowercased columns whose equality predicates were applied by the access path. */
  coveredColumns: Set<string>;
}

/** Look up rows for a simple `FROM table WHERE ...` using PK, a covering equality index, or an automatic hash. */
export function tryIndexedTableRows(from: FromItem, where: Expr, env: ExecutionEnv): TableRowLookup | null {
  if (from.type !== "table") return null;
  return lookupTableRows(from, where, env);
}

export function lookupTableRows(from: TableRef, where: Expr, env: ExecutionEnv): TableRowLookup | null {
  const alias = from.alias ?? from.name;
  const qualified = from.schema ? `${from.schema}.${from.name}` : from.name;
  const db = env.state.databaseForSchema(from.schema, qualified);
  if (["sqlite_schema", "sqlite_master", "sqlite_temp_schema", "sqlite_temp_master"].includes(from.name.toLowerCase()))
    return null;
  if (db.virtualTables.has(from.name.toLowerCase()) || db.views.has(from.name.toLowerCase())) return null;
  if (env.ctes.has(from.name.toLowerCase())) return null;

  let table: Table;
  try {
    table = db.getTable(from.name);
  } catch (error) {
    if (!isExpectedFastPathMiss(error)) throw error;
    return null;
  }

  const parts = conjunctions(where);
  const equalities = parts
    .map(equalityAgainstConst)
    .filter((item): item is ConstEquality => item !== null)
    .filter((item) => matchesTable(item.table, alias, table.name));

  const evalConst = (expr: Expr): SqlValue | undefined => {
    try {
      return evalExpr(expr, env.createEvalContext(null));
    } catch (error) {
      if (error instanceof SqliteError) return undefined;
      throw error;
    }
  };

  const resolved: { table: string | null; column: string; value: SqlValue }[] = [];
  for (const eq of equalities) {
    const value = evalConst(eq.valueExpr);
    if (value === undefined) continue;
    resolved.push({ table: eq.table, column: eq.column, value });
  }

  const pk = table.integerPkColumn();
  for (const eq of resolved) {
    const col = eq.column.toLowerCase();
    if (isRowidName(eq.column) || (pk && col === pk.name.toLowerCase())) {
      const row = table.getByKey(eq.value);
      const coveredColumns = new Set<string>([col, "rowid", "_rowid_", "oid"]);
      if (pk) coveredColumns.add(pk.nameLower ?? pk.name.toLowerCase());
      if (row) return { table, alias, rows: [row], coveredColumns };
      if (eq.value === null || typeof eq.value === "number" || typeof eq.value === "bigint") {
        return { table, alias, rows: [], coveredColumns };
      }
      return null;
    }
  }

  const byColumn = new Map<string, SqlValue>();
  for (const eq of resolved) byColumn.set(eq.column.toLowerCase(), eq.value);
  // Columns compared only with a bare literal or parameter, so no COLLATE on the value applies.
  const collated = new Set(
    equalities
      .filter((eq) => eq.valueExpr.type !== "literal" && eq.valueExpr.type !== "parameter")
      .map((eq) => eq.column.toLowerCase()),
  );
  const plainColumns = new Set(
    equalities.map((eq) => eq.column.toLowerCase()).filter((column) => !collated.has(column)),
  );

  let best: IndexLookup | null = null;
  for (const indexName of table.indexes) {
    const index = db.indexes.get(indexName.toLowerCase());
    if (!index) continue;
    if (
      index.columns.some(
        (indexed) =>
          !indexed.expr &&
          (indexed.collate ?? "BINARY").toUpperCase() !==
            (
              table.columns.find((column) => column.name.toLowerCase() === indexed.name.toLowerCase())?.collate ??
              "BINARY"
            ).toUpperCase(),
      )
    )
      continue;
    if (index.where && !parts.some((part) => exprEquals(part, index.where!))) continue;

    if (index.columns.some((column) => column.expr)) {
      const prefix: SqlValue[] = [];
      for (const column of index.columns) {
        if (!column.expr) {
          const value = byColumn.get(column.name.toLowerCase());
          if (value === undefined) break;
          prefix.push(normalizeForCollation(value, column.collate ?? "BINARY"));
          continue;
        }
        const match = parts.map(equalityAgainstExpr).find((item) => item && exprEquals(item.expr, column.expr!));
        if (!match) break;
        const value = evalConst(match.valueExpr);
        if (value === undefined) break;
        prefix.push(normalizeForCollation(value, column.collate ?? "BINARY"));
      }
      if (prefix.length === 0) continue;
      const full = prefix.length === index.columns.length;
      const rowids = full ? index.store.lookup(prefix) : index.store.lookupPrefix(prefix);
      const next = considerIndexLookup(best, {
        rowids,
        columns: index.columns.slice(0, prefix.length).map((column) => column.name.toLowerCase()),
        prefixLen: prefix.length,
        uniqueFull: index.unique && full,
      });
      best = next.best;
      if (next.stop) break;
      continue;
    }

    const prefix: SqlValue[] = [];
    for (const column of index.columns) {
      const value = byColumn.get(column.name.toLowerCase());
      if (value === undefined) break;
      prefix.push(normalizeForCollation(value, column.collate ?? "BINARY"));
    }
    if (prefix.length === 0) continue;
    const full = prefix.length === index.columns.length;
    const rowids = full ? index.store.lookup(prefix) : index.store.lookupPrefix(prefix);
    const columns = index.columns.slice(0, prefix.length).map((column) => column.name.toLowerCase());
    // No row matches: answer at once rather than scan a wider candidate set to prove it.
    if (rowids.length === 0 && exactTextPrefix(table, index.columns, prefix, plainColumns)) {
      return { table, alias, rows: [], coveredColumns: new Set(columns) };
    }
    const next = considerIndexLookup(best, {
      rowids,
      columns,
      prefixLen: prefix.length,
      uniqueFull: index.unique && full,
    });
    best = next.best;
    if (next.stop) break;
  }

  if (best) {
    const rows: Row[] = [];
    for (const rowid of best.rowids) {
      const row = table.get(rowid);
      if (row) rows.push(row);
    }
    rows.sort((a, b) => compareRowids(a.rowid, b.rowid));
    return { table, alias, rows, coveredColumns: new Set(best.columns) };
  }

  for (const eq of resolved) {
    const col = eq.column.toLowerCase();
    if (isRowidName(eq.column)) continue;
    const hashed = table.lookupEquality(col, eq.value);
    if (!hashed) continue;
    hashed.sort((a, b) => compareRowids(a.rowid, b.rowid));
    return { table, alias, rows: hashed, coveredColumns: new Set([col]) };
  }

  // A bounded conjunction uses a closed index interval as a candidate superset.
  // The executor still evaluates every predicate, including exclusive endpoints.
  const comparisons = parts.map(rangeAgainstConst).filter((item) => item !== null);
  let bounded: ReturnType<typeof rangeFromBetween> = null;
  for (const lower of comparisons) {
    if (table.withoutRowid) break;
    if (lower.op !== ">" && lower.op !== ">=") continue;
    if (!matchesTable(lower.table, alias, table.name)) continue;
    const upper = comparisons.find(
      (item) =>
        (item.op === "<" || item.op === "<=") &&
        matchesTable(item.table, alias, table.name) &&
        item.column.toLowerCase() === lower.column.toLowerCase(),
    );
    const column = table.columns.find((item) => item.name.toLowerCase() === lower.column.toLowerCase());
    // Numeric columns and numeric constant/parameter bounds have identical index and
    // predicate ordering. Other affinity/collation shapes retain the general executor.
    const independent = (expr: Expr) => expr.type === "literal" || expr.type === "parameter";
    if (
      !upper ||
      !column ||
      !["INTEGER", "REAL", "NUMERIC"].includes(column.affinity) ||
      !independent(lower.valueExpr) ||
      !independent(upper.valueExpr)
    )
      continue;
    if (typeof evalConst(lower.valueExpr) !== "number" || typeof evalConst(upper.valueExpr) !== "number") continue;
    bounded = { ...lower, op: "between", valueExpr2: upper.valueExpr };
    break;
  }
  const range = bounded ?? rangeAgainstConst(where) ?? rangeFromBetween(where);
  if (range && matchesTable(range.table, alias, table.name)) {
    const value = evalConst(range.valueExpr);
    const value2 = range.valueExpr2 ? evalConst(range.valueExpr2) : undefined;
    if (value !== undefined) {
      for (const indexName of table.indexes) {
        const index = db.indexes.get(indexName.toLowerCase());
        if (!index || index.where || index.columns.length !== 1) continue;
        if (index.columns[0]!.expr) continue;
        if (index.columns[0]!.name.toLowerCase() !== range.column.toLowerCase()) continue;
        const column = table.columns.find((column) => column.name.toLowerCase() === range.column.toLowerCase());
        const bound = normalizeForCollation(
          column ? applyAffinity(value, column.affinity) : value,
          index.columns[0]!.collate ?? "BINARY",
        );
        const bound2 =
          value2 !== undefined
            ? normalizeForCollation(
                column ? applyAffinity(value2, column.affinity) : value2,
                index.columns[0]!.collate ?? "BINARY",
              )
            : undefined;
        const rowids = index.store.rangeLookup(range.op, bound, bound2);
        const rows: Row[] = [];
        for (const rowid of rowids) {
          const row = table.get(rowid);
          if (row) rows.push(row);
        }
        return { table, alias, rows, coveredColumns: new Set([range.column.toLowerCase()]) };
      }
    }
  }

  return null;
}

function rangeAgainstConst(
  expr: Expr,
): { table: string | null; column: string; op: ">" | ">=" | "<" | "<="; valueExpr: Expr; valueExpr2?: Expr } | null {
  if (expr.type !== "binary") return null;
  const op = expr.op;
  if (op !== ">" && op !== ">=" && op !== "<" && op !== "<=") return null;
  if (expr.left.type === "column" && isRowIndependentExpr(expr.right)) {
    return { table: expr.left.table, column: expr.left.name, op, valueExpr: expr.right };
  }
  if (expr.right.type === "column" && isRowIndependentExpr(expr.left)) {
    const flipped = op === ">" ? "<" : op === ">=" ? "<=" : op === "<" ? ">" : ">=";
    return { table: expr.right.table, column: expr.right.name, op: flipped, valueExpr: expr.left };
  }
  return null;
}

function rangeFromBetween(
  expr: Expr,
): { table: string | null; column: string; op: "between"; valueExpr: Expr; valueExpr2: Expr } | null {
  if (expr.type !== "between" || expr.not || expr.expr.type !== "column") return null;
  if (!isRowIndependentExpr(expr.lower) || !isRowIndependentExpr(expr.upper)) return null;
  return {
    table: expr.expr.table,
    column: expr.expr.name,
    op: "between",
    valueExpr: expr.lower,
    valueExpr2: expr.upper,
  };
}

export function tryIndexedOrder(
  from: FromItem,
  order: { expr: Expr; dir: "ASC" | "DESC" },
  env: ExecutionEnv,
  limit?: number,
): TableRowLookup | null {
  if (from.type !== "table" || order.expr.type !== "column") return null;
  const alias = from.alias ?? from.name;
  if (!matchesTable(order.expr.table, alias, from.name)) return null;
  const db = env.state.databaseForSchema(from.schema, from.schema ? `${from.schema}.${from.name}` : from.name);
  let table: Table;
  try {
    table = db.getTable(from.name);
  } catch (error) {
    if (!isExpectedFastPathMiss(error)) throw error;
    return null;
  }
  const col = order.expr.name.toLowerCase();
  for (const indexName of table.indexes) {
    const index = db.indexes.get(indexName.toLowerCase());
    if (!index || index.where || index.columns.length !== 1 || index.columns[0]!.expr) continue;
    if (index.columns[0]!.name.toLowerCase() !== col) continue;
    const declaredCollation = table.columns.find((column) => column.name.toLowerCase() === col)?.collate ?? "BINARY";
    if ((index.columns[0]!.collate ?? "BINARY").toUpperCase() !== declaredCollation.toUpperCase()) continue;
    const desc = order.dir === "DESC";
    const rows: Row[] = [];
    for (const rowid of index.store.orderedRowids(desc)) {
      const row = table.get(rowid);
      if (row) rows.push(row);
      if (limit !== undefined && rows.length >= limit) break;
    }
    return { table, alias, rows, coveredColumns: new Set([col]) };
  }
  return null;
}

interface IndexLookup {
  rowids: readonly Rowid[];
  columns: string[];
  prefixLen: number;
  uniqueFull: boolean;
}

/** Unique full-key lookups are authoritative (including misses). Empty prefix hits are not. */
/**
 * Whether an index lookup on `prefix` misses only when no row can match: every value is text
 * compared with a TEXT column under the collation the index keeps, so no affinity conversion or
 * other collation could make a row equal that the index does not hold under the same key.
 */
function exactTextPrefix(
  table: Table,
  columns: readonly IndexedColumn[],
  prefix: readonly SqlValue[],
  plainColumns: ReadonlySet<string>,
): boolean {
  return prefix.every((value, i) => {
    const indexed = columns[i];
    if (typeof value !== "string" || !indexed) return false;
    const name = indexed.name.toLowerCase();
    if (!plainColumns.has(name)) return false;
    const column = table.columns.find((item) => (item.nameLower ?? item.name.toLowerCase()) === name);
    return column?.affinity === "TEXT" && (indexed.collate ?? "BINARY") === (column.collate ?? "BINARY");
  });
}

function considerIndexLookup(
  best: IndexLookup | null,
  candidate: IndexLookup,
): { best: IndexLookup | null; stop: boolean } {
  if (candidate.uniqueFull) return { best: candidate, stop: true };
  if (candidate.rowids.length === 0) return { best, stop: false };
  if (!best || candidate.prefixLen > best.prefixLen) return { best: candidate, stop: false };
  return { best, stop: false };
}

function compareRowids(left: Rowid, right: Rowid): number {
  const a = typeof left === "bigint" ? left : BigInt(left);
  const b = typeof right === "bigint" ? right : BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface JoinProbe {
  table: Table;
  alias: string;
  /** When true, ON is fully applied by the probe (skip re-eval). */
  covering: boolean;
  lookup: (leftCellsValue: (table: string | null, name: string) => SqlValue) => Row[];
}

/** Equality join keys extracted from ON (column = column), for hash join when no index probe. */
export interface JoinEqualityKeys {
  /** Right-side column names in join-key order. */
  rightColumns: string[];
  /** Corresponding left-side (probe) column references. */
  leftKeys: { table: string | null; column: string }[];
}

export function tryJoinEqualityKeys(right: FromItem, on: Expr | null, env?: ExecutionEnv): JoinEqualityKeys | null {
  if (!on || right.type !== "table") return null;
  if (env) {
    const db = env.state.databaseForSchema(right.schema, right.schema ? `${right.schema}.${right.name}` : right.name);
    if (db.virtualTables.has(right.name.toLowerCase()) || db.views.has(right.name.toLowerCase())) return null;
    if (env.ctes.has(right.name.toLowerCase())) return null;
  }
  const alias = right.alias ?? right.name;
  const pairs: { rightColumn: string; leftTable: string | null; leftColumn: string }[] = [];
  for (const part of conjunctions(on)) {
    if (part.type !== "binary" || (part.op !== "=" && part.op !== "==")) continue;
    if (part.left.type !== "column" || part.right.type !== "column") continue;
    const leftOnRight = columnOnTable(part.left, alias, right.name);
    const rightOnRight = columnOnTable(part.right, alias, right.name);
    if (leftOnRight && !rightOnRight) {
      pairs.push({ rightColumn: part.left.name, leftTable: part.right.table, leftColumn: part.right.name });
    } else if (rightOnRight && !leftOnRight) {
      pairs.push({ rightColumn: part.right.name, leftTable: part.left.table, leftColumn: part.left.name });
    }
  }
  if (pairs.length === 0) return null;
  // Require the entire ON to be only equality conjunctions (no leftover predicates).
  const parts = conjunctions(on);
  if (parts.length !== pairs.length) return null;
  for (const part of parts) {
    if (part.type !== "binary" || (part.op !== "=" && part.op !== "==")) return null;
    if (part.left.type !== "column" || part.right.type !== "column") return null;
  }
  // rowid join keys need ScopeRow.rowid, not a regular cell — keep nested loop.
  if (pairs.some((pair) => isRowidName(pair.rightColumn))) return null;
  return {
    rightColumns: pairs.map((pair) => pair.rightColumn),
    leftKeys: pairs.map((pair) => ({ table: pair.leftTable, column: pair.leftColumn })),
  };
}

export function tryJoinProbe(right: FromItem, on: Expr | null, env: ExecutionEnv): JoinProbe | null {
  if (!on || right.type !== "table") return null;
  const alias = right.alias ?? right.name;
  const db = env.state.databaseForSchema(right.schema, right.schema ? `${right.schema}.${right.name}` : right.name);
  if (db.virtualTables.has(right.name.toLowerCase()) || db.views.has(right.name.toLowerCase())) return null;
  if (env.ctes.has(right.name.toLowerCase())) return null;
  let table: Table;
  try {
    table = db.getTable(right.name);
  } catch {
    return null;
  }

  const pairs: { rightColumn: string; leftTable: string | null; leftColumn: string }[] = [];
  for (const part of conjunctions(on)) {
    if (part.type !== "binary" || (part.op !== "=" && part.op !== "==")) continue;
    if (part.left.type !== "column" || part.right.type !== "column") continue;
    const leftOnRight = columnOnTable(part.left, alias, table.name);
    const rightOnRight = columnOnTable(part.right, alias, table.name);
    if (leftOnRight && !rightOnRight) {
      pairs.push({ rightColumn: part.left.name, leftTable: part.right.table, leftColumn: part.right.name });
    } else if (rightOnRight && !leftOnRight) {
      pairs.push({ rightColumn: part.right.name, leftTable: part.left.table, leftColumn: part.left.name });
    }
  }
  if (pairs.length === 0) return null;

  const pk = table.integerPkColumn();
  const pkPair = pairs.find(
    (pair) => isRowidName(pair.rightColumn) || (pk && pair.rightColumn.toLowerCase() === pk.name.toLowerCase()),
  );
  if (pkPair) {
    return {
      table,
      alias,
      covering: pairs.length === 1,
      lookup: (getLeft) => {
        const value = getLeft(pkPair.leftTable, pkPair.leftColumn);
        const row = table.getByKey(value);
        return row ? [row] : [];
      },
    };
  }

  for (const indexName of table.indexes) {
    const index: IndexInfo | undefined = db.indexes.get(indexName.toLowerCase());
    if (!index || index.where) continue;
    const prefixPairs: typeof pairs = [];
    for (const column of index.columns) {
      const pair = pairs.find((item) => item.rightColumn.toLowerCase() === column.name.toLowerCase());
      if (!pair) break;
      prefixPairs.push(pair);
    }
    if (prefixPairs.length !== index.columns.length) continue;
    return {
      table,
      alias,
      covering: prefixPairs.length === pairs.length,
      lookup: (getLeft) => {
        const values = prefixPairs.map((pair, i) =>
          normalizeForCollation(getLeft(pair.leftTable, pair.leftColumn), index.columns[i]?.collate ?? "BINARY"),
        );
        const rows: Row[] = [];
        for (const rowid of index.store.lookup(values)) {
          const row = table.get(rowid);
          if (row) rows.push(row);
        }
        rows.sort((a, b) => compareRowids(a.rowid, b.rowid));
        return rows;
      },
    };
  }

  if (pairs.length === 1) {
    const pair = pairs[0]!;
    const col = pair.rightColumn.toLowerCase();
    if (!isRowidName(pair.rightColumn) && table.ensureEqualityHash(col)) {
      return {
        table,
        alias,
        covering: true,
        lookup: (getLeft) => {
          const rows = table.lookupEquality(col, getLeft(pair.leftTable, pair.leftColumn));
          return rows ?? [];
        },
      };
    }
  }
  return null;
}

function columnOnTable(column: { table: string | null; name: string }, alias: string, tableName: string): boolean {
  return column.table !== null && matchesTable(column.table, alias, tableName);
}
