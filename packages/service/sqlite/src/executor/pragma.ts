import type { Expr } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { splitQualifiedName } from "../storage/database-state.ts";
import type { ExecutionEnv } from "./env.ts";
import {
  coercePragmaInt,
  coercePragmaTruthy,
  evalPragmaArgs,
  evalPragmaSetValue,
  queryPragma,
} from "./pragma-engine.ts";
import { emptyResult, type ResultSet, valuesToResult } from "./result.ts";

export function executePragma(name: string, expr: Expr | null, env: ExecutionEnv): ResultSet {
  const { schema, bare } = splitQualifiedName(name);
  const key = bare.toLowerCase();
  if (schema && !["main", "temp"].includes(schema.toLowerCase()) && !env.state.attached.has(schema.toLowerCase())) {
    throw new SqliteError(`unknown database ${schema}`, "other");
  }
  const state = env.state.databaseForSchema(schema);
  if (key === "recursive_triggers" && expr !== null) {
    env.state.recursiveTriggers = coercePragmaTruthy(evalPragmaSetValue(expr, env));
    return emptyResult(0, env.state.lastInsertRowid);
  }
  if (key === "temp_store" && expr !== null) {
    const value = evalPragmaSetValue(expr, env);
    const text = String(value).toLowerCase();
    const number = text === "memory" ? 2 : text === "file" ? 1 : coercePragmaInt(value);
    env.state.tempStore = number >= 0 && number <= 2 ? number : 0;
    return emptyResult(0, env.state.lastInsertRowid);
  }
  if (key === "busy_timeout" && expr !== null) {
    env.state.busyTimeout = Math.max(0, coercePragmaInt(evalPragmaSetValue(expr, env)) | 0);
    return valuesToResult(["timeout"], [[env.state.busyTimeout]], 0, env.state.lastInsertRowid);
  }

  // Writable statement forms
  if (key === "foreign_keys" && expr !== null) {
    const value = evalPragmaSetValue(expr, env);
    if (!env.transactions.inTransaction) env.state.foreignKeysEnabled = coercePragmaTruthy(value);
    return emptyResult(0, env.state.lastInsertRowid);
  }
  if (key === "case_sensitive_like" && expr !== null) {
    const value = evalPragmaSetValue(expr, env);
    env.state.caseSensitiveLike = coercePragmaTruthy(value);
    return emptyResult(0, env.state.lastInsertRowid);
  }
  if ((key === "user_version" || key === "schema_version") && expr !== null) {
    const value = evalPragmaSetValue(expr, env);
    const num = coercePragmaInt(value);
    // The header field is a signed 32-bit integer; SQLite reads out-of-range text/integers as 0.
    if (key === "user_version") state.userVersion = num >= -2147483648 && num <= 2147483647 ? num : 0;
    else state.schemaVersion = num;
    return emptyResult(0, env.state.lastInsertRowid);
  }

  const args = evalPragmaArgs(expr, env);
  const result = queryPragma(key, args, env, schema);
  if (result.columns.length === 0 && result.rows.length === 0) {
    return emptyResult(0, env.state.lastInsertRowid);
  }
  return valuesToResult(result.columns, result.rows, 0, env.state.lastInsertRowid);
}
