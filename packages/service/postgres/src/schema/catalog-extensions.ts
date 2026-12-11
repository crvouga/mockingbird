import type { Relation, RelColumn } from "../executor/relation.ts";
import type { EngineCtx } from "../expressions/context.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import { numericFromBigInt } from "../types/numeric.ts";
import type { Datum, TypeId } from "../types/value.ts";
import { isExtensionView } from "./extension-views.ts";
import { AVAILABLE_EXTENSIONS, installedExtension, installedExtensions } from "./extensions.ts";
import { hypotheticalIndexesRelation } from "./hypothetical.ts";

type ColSpec = readonly [name: string, type: TypeId];

function rel(specs: readonly ColSpec[], rows: Datum[][], table: string): Relation {
  const columns: RelColumn[] = specs.map(([name, type]) => ({ name, type, table }));
  return { columns, rows };
}

/** `pg_extension`: one row per installed extension. */
function pgExtension(state: DatabaseState, namespaceOid: (schema: string) => number): Relation {
  const rows: Datum[][] = installedExtensions(state).map((ext) => [
    ext.oid,
    ext.spec.name,
    10,
    namespaceOid(ext.schema),
    ext.spec.relocatable,
    ext.version,
    null,
    null,
  ]);
  return rel(
    [
      ["oid", "oid"],
      ["extname", "name"],
      ["extowner", "oid"],
      ["extnamespace", "oid"],
      ["extrelocatable", "bool"],
      ["extversion", "text"],
      ["extconfig", "oid[]"],
      ["extcondition", "text[]"],
    ],
    rows,
    "pg_extension",
  );
}

/** `pg_available_extensions`: one row per extension `CREATE EXTENSION` can install. */
function pgAvailableExtensions(state: DatabaseState): Relation {
  const rows: Datum[][] = AVAILABLE_EXTENSIONS.map((spec) => [
    spec.name,
    spec.defaultVersion,
    installedExtension(state, spec)?.version ?? null,
    spec.comment,
  ]);
  return rel(
    [
      ["name", "name"],
      ["default_version", "text"],
      ["installed_version", "text"],
      ["comment", "text"],
    ],
    rows,
    "pg_available_extensions",
  );
}

/** `pg_available_extension_versions`: one row per installable version. */
function pgAvailableExtensionVersions(state: DatabaseState): Relation {
  const rows: Datum[][] = [];
  for (const spec of AVAILABLE_EXTENSIONS) {
    const installed = installedExtension(state, spec);
    for (const version of spec.versions) {
      rows.push([
        spec.name,
        version,
        installed?.version === version,
        true,
        spec.trusted ?? true,
        spec.relocatable,
        spec.builtinSchema ?? null,
        null,
        spec.comment,
      ]);
    }
  }
  return rel(
    [
      ["name", "name"],
      ["version", "text"],
      ["installed", "bool"],
      ["superuser", "bool"],
      ["trusted", "bool"],
      ["relocatable", "bool"],
      ["schema", "name"],
      ["requires", "name[]"],
      ["comment", "text"],
    ],
    rows,
    "pg_available_extension_versions",
  );
}

export const EXTENSION_CATALOG_RELATIONS: readonly string[] = [
  "pg_extension",
  "pg_available_extensions",
  "pg_available_extension_versions",
];

/** Extension catalogs of `pg_catalog`, or null when `name` is not one of them. */
export function extensionCatalogRelation(
  state: DatabaseState,
  name: string,
  namespaceOid: (schema: string) => number,
): Relation | null {
  switch (name) {
    case "pg_extension":
      return pgExtension(state, namespaceOid);
    case "pg_available_extensions":
      return pgAvailableExtensions(state);
    case "pg_available_extension_versions":
      return pgAvailableExtensionVersions(state);
    default:
      return null;
  }
}

const COUNTER_COLUMNS = (names: readonly string[]): ColSpec[] => names.map((name) => [name, "int8"]);
const TIME_COLUMNS = (names: readonly string[]): ColSpec[] => names.map((name) => [name, "float8"]);

/** The columns of `pg_stat_statements` 1.12 (PostgreSQL 18), in order. */
const PG_STAT_STATEMENTS_COLUMNS: readonly ColSpec[] = [
  ["userid", "oid"],
  ["dbid", "oid"],
  ["toplevel", "bool"],
  ["queryid", "int8"],
  ["query", "text"],
  ...COUNTER_COLUMNS(["plans"]),
  ...TIME_COLUMNS(["total_plan_time", "min_plan_time", "max_plan_time", "mean_plan_time", "stddev_plan_time"]),
  ...COUNTER_COLUMNS(["calls"]),
  ...TIME_COLUMNS(["total_exec_time", "min_exec_time", "max_exec_time", "mean_exec_time", "stddev_exec_time"]),
  ...COUNTER_COLUMNS([
    "rows",
    "shared_blks_hit",
    "shared_blks_read",
    "shared_blks_dirtied",
    "shared_blks_written",
    "local_blks_hit",
    "local_blks_read",
    "local_blks_dirtied",
    "local_blks_written",
    "temp_blks_read",
    "temp_blks_written",
  ]),
  ...TIME_COLUMNS([
    "shared_blk_read_time",
    "shared_blk_write_time",
    "local_blk_read_time",
    "local_blk_write_time",
    "temp_blk_read_time",
    "temp_blk_write_time",
  ]),
  ...COUNTER_COLUMNS(["wal_records", "wal_fpi"]),
  ["wal_bytes", "numeric"],
  ...COUNTER_COLUMNS(["wal_buffers_full", "jit_functions"]),
  ["jit_generation_time", "float8"],
  ["jit_inlining_count", "int8"],
  ["jit_inlining_time", "float8"],
  ["jit_optimization_count", "int8"],
  ["jit_optimization_time", "float8"],
  ["jit_emission_count", "int8"],
  ["jit_emission_time", "float8"],
  ["jit_deform_count", "int8"],
  ["jit_deform_time", "float8"],
  ...COUNTER_COLUMNS(["parallel_workers_to_launch", "parallel_workers_launched"]),
  ["stats_since", "timestamptz"],
  ["minmax_stats_since", "timestamptz"],
];

/** `pg_stat_statements`: one row per distinct normalized statement run since the extension was created. */
function pgStatStatements(ctx: EngineCtx): Relation {
  const state = ctx.state;
  const rows: Datum[][] = [];
  for (const e of state.statementStats?.entries.values() ?? []) {
    const mean = e.totalExecTime / e.calls;
    const stddev = Math.sqrt(e.m2 / e.calls);
    rows.push([
      e.userid,
      e.dbid,
      true,
      e.queryid,
      e.query,
      0n,
      0,
      0,
      0,
      0,
      0,
      BigInt(e.calls),
      e.totalExecTime,
      e.minExecTime,
      e.maxExecTime,
      mean,
      stddev,
      BigInt(e.rows),
      ...new Array<Datum>(10).fill(0n), // shared / local / temp block counters
      ...new Array<Datum>(6).fill(0), // block read / write times
      0n, // wal_records
      0n, // wal_fpi
      numericFromBigInt(0n),
      0n, // wal_buffers_full
      0n, // jit_functions
      0,
      0n,
      0,
      0n,
      0,
      0n,
      0,
      0n,
      0,
      0n, // parallel_workers_to_launch
      0n, // parallel_workers_launched
      e.statsSince,
      e.minmaxStatsSince,
    ]);
  }
  return rel(PG_STAT_STATEMENTS_COLUMNS, rows, "pg_stat_statements");
}

function pgStatStatementsInfo(state: DatabaseState): Relation {
  const stats = state.statementStats;
  return rel(
    [
      ["dealloc", "int8"],
      ["stats_reset", "timestamptz"],
    ],
    [[BigInt(stats?.dealloc ?? 0), stats?.statsReset ?? null]],
    "pg_stat_statements_info",
  );
}

/** A view an installed extension owns in `schema`, or null. */
export function extensionViewRelation(ctx: EngineCtx, schema: string, name: string): Relation | null {
  if (!isExtensionView(ctx.state, schema, name)) return null;
  if (name === "hypopg_list_indexes") return hypotheticalIndexesRelation(ctx);
  return name === "pg_stat_statements" ? pgStatStatements(ctx) : pgStatStatementsInfo(ctx.state);
}
