/**
 * contrib/pg_stat_statements 1.12, installed by `CREATE EXTENSION pg_stat_statements` (#961). The
 * extension owns two views in its schema (`pg_stat_statements`, `pg_stat_statements_info`, built in
 * `schema/catalog-extensions.ts` from the statistics of `runtime/statement-stats.ts`) and the
 * function installed here. The set-returning functions PostgreSQL builds the views on
 * (`pg_stat_statements(showtext)`, `pg_stat_statements_info()`) are not installed: querying the
 * views is how the extension is used, and calling them fails as an undefined function.
 */
import type { Statement } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { clockMicros } from "../runtime/clock.ts";
import { databaseCatalogContext } from "../runtime/database-context.ts";
import { recordStatement, resetStatements, StatementStats } from "../runtime/statement-stats.ts";
import type { DatabaseState, FunctionData } from "../storage/database-state.ts";
import { currentRole } from "../storage/roles.ts";
import { UNIX_EPOCH_MICROS_FROM_PG } from "../types/datetime.ts";
import { type Datum, type TypedValue, tv } from "../types/value.ts";

/** Marks the function installed by `CREATE EXTENSION pg_stat_statements` (survives PGMM). */
export const PG_STAT_STATEMENTS_BODY = "pg_stat_statements";

/** The views the extension adds to its schema. */
export const PG_STAT_STATEMENTS_VIEWS: readonly string[] = ["pg_stat_statements", "pg_stat_statements_info"];

export function installPgStatStatements(state: DatabaseState, schemaName: string): void {
  const schema = state.getSchema(schemaName);
  const fn: FunctionData = {
    name: "pg_stat_statements_reset",
    schema: schema.name,
    argNames: ["userid", "dbid", "queryid", "minmax_only"],
    argTypes: ["oid", "oid", "int8", "bool"],
    argDefaults: [
      { type: "number_lit", raw: "0" },
      { type: "number_lit", raw: "0" },
      { type: "number_lit", raw: "0" },
      { type: "bool_lit", value: false },
    ],
    returns: "timestamptz",
    returnsSet: false,
    returnsTable: null,
    language: "internal",
    body: null,
    rawBody: PG_STAT_STATEMENTS_BODY,
    strict: true,
    oid: state.nextOid(),
  };
  schema.functions.set(fn.name, [...(schema.functions.get(fn.name) ?? []), fn]);
}

/** Dropping the extension takes its statistics with it (PostgreSQL keeps them for a later CREATE). */
export function uninstallPgStatStatements(state: DatabaseState): void {
  for (const schema of state.schemas.values()) {
    for (const [name, fns] of [...schema.functions.entries()]) {
      const keep = fns.filter((fn) => fn.language !== "internal" || fn.rawBody !== PG_STAT_STATEMENTS_BODY);
      if (keep.length === fns.length) continue;
      if (keep.length === 0) schema.functions.delete(name);
      else schema.functions.set(name, keep);
    }
  }
  state.statementStats = null;
}

/** The schema `pg_stat_statements` is installed in, or null. Cheap: it runs after every statement. */
export function pgStatStatementsSchema(state: DatabaseState): string | null {
  for (const schema of state.schemas.values()) {
    const fns = schema.functions.get("pg_stat_statements_reset");
    if (fns?.some((fn) => fn.language === "internal" && fn.rawBody === PG_STAT_STATEMENTS_BODY)) return schema.name;
  }
  return null;
}

export function evalPgStatStatementsFunction(ctx: EngineCtx, fn: FunctionData, args: TypedValue[]): TypedValue {
  if (fn.name !== "pg_stat_statements_reset") {
    throw pgError("undefined_function", `function ${fn.name} is not implemented`, "42883");
  }
  const now = ctx.clockNow();
  const stats = ctx.state.statementStats;
  if (stats === null) return tv("timestamptz", now);
  // the arguments a call leaves out are the declared defaults: 0, 0, 0 and false
  const given = (i: number): Datum => args[i]?.v ?? null;
  if (args.some((arg) => arg.v === null)) return tv("timestamptz", null);
  resetStatements(
    stats,
    {
      userid: Number(given(0) ?? 0),
      dbid: Number(given(1) ?? 0),
      queryid: BigInt((given(2) ?? 0) as bigint | number),
      minmaxOnly: given(3) === true,
    },
    now,
  );
  return tv("timestamptz", now);
}

/** Reads the database clock when statistics are being kept (0 otherwise): the start of a statement. */
export function statementClockStart(state: DatabaseState): bigint | null {
  return pgStatStatementsSchema(state) === null ? null : clockMicros(state.clock);
}

/**
 * Count one finished statement. Statistics are kept from CREATE EXTENSION until DROP EXTENSION, and
 * only for statements that completed; `startMicros` is {@link statementClockStart} before it ran.
 */
export function trackStatement(
  state: DatabaseState,
  startMicros: bigint | null,
  sql: () => string,
  stmt: Statement,
  rowCount: number,
): void {
  if (pgStatStatementsSchema(state) === null) {
    state.statementStats = null;
    return;
  }
  const end = clockMicros(state.clock);
  const now = end + UNIX_EPOCH_MICROS_FROM_PG;
  const context = databaseCatalogContext(state);
  state.statementStats ??= new StatementStats(now);
  recordStatement(state.statementStats, {
    sql: sql(),
    stmt,
    userid: currentRole(state).oid,
    dbid: 5 + Math.max(0, context.names().indexOf(context.name)),
    rowCount,
    execMs: startMicros === null ? 0 : Math.max(0, Number(end - startMicros)) / 1000,
    now,
  });
}
