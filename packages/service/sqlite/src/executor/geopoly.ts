import type { DeleteStmt, InsertStmt, ResultColumn, UpdateStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { evalExpr } from "../expressions/eval.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";
import { type GeopolyRow, type GeopolyVirtualTable, geopolyRowid, rowidValue } from "../vtable/geopoly.ts";
import type { ExecutionEnv, ScopeRow } from "./env.ts";
import { type ResultSet, resultValues, valuesToResult } from "./result.ts";
import { executeSelect } from "./select.ts";

function validColumn(table: GeopolyVirtualTable, name: string): boolean {
  return (
    ["rowid", "_rowid_", "oid"].includes(name.toLowerCase()) ||
    table.columns.some((column) => column.toLowerCase() === name.toLowerCase())
  );
}

function scope(table: GeopolyVirtualTable, row: GeopolyRow, alias = table.name): ScopeRow {
  return {
    rowid: row.rowid,
    rowidName: "rowid",
    sourceTable: table.name,
    cells: table.columns.map((name) => ({ table: alias, name, value: row.values.get(name.toLowerCase()) ?? null })),
  };
}

function returningNames(columns: ResultColumn[], table: GeopolyVirtualTable): string[] {
  return columns.flatMap((column) =>
    column.type === "star"
      ? table.columns
      : [
          column.alias ??
            (column.expr.type === "column"
              ? column.expr.name
              : (column.sourceSql ?? column.expr.sourceSql ?? column.expr.type)),
        ],
  );
}

export function executeGeopolyInsert(stmt: InsertStmt, table: GeopolyVirtualTable, env: ExecutionEnv): ResultSet {
  if (stmt.upsert) throw new SqliteError(`UPSERT not implemented for virtual table "${table.name}"`);
  const columns = stmt.columns ?? table.columns;
  for (const column of columns)
    if (!validColumn(table, column))
      throw new SqliteError(`table ${table.name} has no column named ${column}`, "other");
  const sources = stmt.values
    ? stmt.values.map((items) => items.map((expr) => evalExpr(expr, env.createEvalContext())))
    : stmt.select
      ? resultValues(executeSelect(stmt.select, env))
      : [columns.map(() => null)];
  const returning: SqlValue[][] = [];
  let changes = 0;
  let last = env.state.lastInsertRowid;
  for (const source of sources) {
    if (source.length !== columns.length)
      throw new SqliteError(
        stmt.columns
          ? `${source.length} values for ${columns.length} columns`
          : `table ${table.name} has ${columns.length} columns but ${source.length} values were supplied`,
      );
    const values = new Map(columns.map((column, index) => [column.toLowerCase(), source[index] ?? null]));
    try {
      last = table.insert(values, stmt.mode === "replace" || stmt.mode === "insert_or_replace");
    } catch (error) {
      if (stmt.mode === "insert_or_ignore" && error instanceof SqliteError && error.category === "constraint_unique")
        continue;
      throw error;
    }
    changes++;
    env.state.recordChange(1, last);
    if (stmt.returning.length) {
      const explicit = rowidValue(values);
      const ctx = env.createEvalContext(
        scope(table, { rowid: explicit === null ? -1 : geopolyRowid(explicit), values }),
      );
      returning.push(
        stmt.returning.flatMap((column) =>
          column.type === "star"
            ? table.columns.map((name) => values.get(name.toLowerCase()) ?? null)
            : [evalExpr(column.expr, ctx)],
        ),
      );
    }
  }
  env.state.changes = changes;
  return valuesToResult(returningNames(stmt.returning, table), returning, changes, last);
}

export function executeGeopolyUpdate(stmt: UpdateStmt, table: GeopolyVirtualTable, env: ExecutionEnv): ResultSet {
  if (stmt.returning.length) throw new SqliteError("UPDATE RETURNING is not available on virtual tables");
  for (const item of stmt.set)
    for (const name of item.columns)
      if (!validColumn(table, name)) throw new SqliteError(`no such column: ${name}`, "no_such_column");
  const candidates = table
    .scan()
    .filter(
      (row) =>
        !stmt.where ||
        isTruthySql(evalExpr(stmt.where, env.createEvalContext(scope(table, row, stmt.alias ?? table.name)))) === true,
    );
  let changes = 0;
  for (const row of candidates) {
    const ctx = env.createEvalContext(scope(table, row, stmt.alias ?? table.name));
    const updates = new Map<string, SqlValue>();
    for (const item of stmt.set) {
      let values: SqlValue[];
      if (item.expr.type === "row") values = item.expr.values.map((value) => evalExpr(value, ctx));
      else if (item.expr.type === "subquery" && item.columns.length > 1) {
        const result = ctx.executeSelect!(item.expr.select);
        if (result.columns.length !== item.columns.length)
          throw new SqliteError(`${item.columns.length} columns assigned ${result.columns.length} values`);
        values = result.rows[0] ?? item.columns.map(() => null);
      } else values = [evalExpr(item.expr, ctx)];
      if (values.length !== item.columns.length)
        throw new SqliteError(`${item.columns.length} columns assigned ${values.length} values`);
      item.columns.forEach((name, index) => {
        updates.set(name.toLowerCase(), values[index] ?? null);
      });
    }
    try {
      table.update(row.rowid, updates, stmt.or === "replace");
    } catch (error) {
      if (stmt.or === "ignore" && error instanceof SqliteError && error.category === "constraint_unique") continue;
      throw error;
    }
    env.state.recordChange(1);
    changes++;
  }
  env.state.changes = changes;
  return valuesToResult([], [], changes, env.state.lastInsertRowid);
}

export function executeGeopolyDelete(stmt: DeleteStmt, table: GeopolyVirtualTable, env: ExecutionEnv): ResultSet {
  if (stmt.returning.length) throw new SqliteError("DELETE RETURNING is not available on virtual tables");
  const candidates = table
    .scan()
    .filter(
      (row) =>
        !stmt.where ||
        isTruthySql(evalExpr(stmt.where, env.createEvalContext(scope(table, row, stmt.alias ?? table.name)))) === true,
    );
  for (const row of candidates) table.delete(row.rowid);
  env.state.recordChange(candidates.length);
  return valuesToResult([], [], candidates.length, env.state.lastInsertRowid);
}
