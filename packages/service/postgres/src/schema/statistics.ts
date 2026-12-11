import { RowScope } from "../executor/relation.ts";
import { makeEvalScope } from "../executor/select.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { evalAsPredicate, evalExpr } from "../expressions/eval.ts";
import type { DatabaseState, IndexMeta, TableData } from "../storage/database-state.ts";
import { datumCompare, datumKey } from "../types/compare.ts";
import type { Datum, TypeId } from "../types/value.ts";

const suppressed = new WeakMap<DatabaseState, number>();
export const usageTrackingEnabled = (state: DatabaseState): boolean => !suppressed.get(state);
export function withoutUsageTracking<T>(state: DatabaseState, operation: () => T): T {
  const previous = suppressed.get(state) ?? 0;
  suppressed.set(state, previous + 1);
  try {
    return operation();
  } finally {
    if (previous) suppressed.set(state, previous);
    else suppressed.delete(state);
  }
}

/** Nontransactional activity counters. Clones share this object; rollback never restores it. */
export interface RelationUsage {
  scans: bigint;
  tuplesRead: bigint;
  tuplesFetched: bigint;
  lastScan: number | null;
  inserted: bigint;
  updated: bigint;
  deleted: bigint;
  dead: bigint;
  modified: bigint;
}
export interface UsageStatistics {
  tables: Map<number, RelationUsage>;
  indexes: Map<number, RelationUsage>;
  statsReset: number | null;
  xactCommit: bigint;
  xactRollback: bigint;
}
export function createUsageStatistics(): UsageStatistics {
  return { tables: new Map(), indexes: new Map(), statsReset: null, xactCommit: 0n, xactRollback: 0n };
}
export function relationUsage(map: Map<number, RelationUsage>, oid: number): RelationUsage {
  let stats = map.get(oid);
  if (!stats) {
    stats = {
      scans: 0n,
      tuplesRead: 0n,
      tuplesFetched: 0n,
      lastScan: null,
      inserted: 0n,
      updated: 0n,
      deleted: 0n,
      dead: 0n,
      modified: 0n,
    };
    map.set(oid, stats);
  }
  return stats;
}
const readRevisions = new WeakMap<TableData, number>();
export const readIndexRevision = (table: TableData): number => readRevisions.get(table) ?? 0;
export function recordTableWrite(
  state: DatabaseState,
  table: TableData,
  kind: "insert" | "update" | "delete",
  count: number,
): void {
  readRevisions.set(table, readIndexRevision(table) + 1);
  if (!usageTrackingEnabled(state)) return;
  const stats = relationUsage(state.usageStats.tables, table.oid);
  const n = BigInt(count);
  if (kind === "insert") stats.inserted += n;
  if (kind === "update") stats.updated += n;
  if (kind === "delete") stats.deleted += n;
  if (kind !== "insert") stats.dead += n;
  stats.modified += n;
}
export function recordTransaction(state: DatabaseState, committed: boolean): void {
  if (!usageTrackingEnabled(state)) return;
  if (committed) state.usageStats.xactCommit++;
  else state.usageStats.xactRollback++;
}
export function recordSequentialScan(state: DatabaseState, table: TableData, rows: number): void {
  if (!usageTrackingEnabled(state)) return;
  const stats = relationUsage(state.usageStats.tables, table.oid);
  stats.scans++;
  stats.tuplesRead += BigInt(rows);
  stats.lastScan = state.clock().getTime();
}
export function recordIndexUsage(
  state: DatabaseState,
  index: IndexMeta,
  read: number,
  fetched = read,
  searches = 1,
): void {
  if (!usageTrackingEnabled(state)) return;
  const stats = relationUsage(state.usageStats.indexes, index.oid ?? 0);
  stats.scans += BigInt(searches);
  stats.tuplesRead += BigInt(read);
  stats.tuplesFetched += BigInt(fetched);
  stats.lastScan = state.clock().getTime();
}
export interface ColumnStatistics {
  type: TypeId;
  nullFrac: number;
  avgWidth: number;
  nDistinct: number;
  mostCommonVals: Datum[] | null;
  mostCommonFreqs: number[] | null;
  histogramBounds: Datum[] | null;
  correlation: number | null;
}
export interface IndexBuildProgress {
  pid: number;
  datid: number;
  datname: string;
  relid: number;
  indexRelid: number;
  command: string;
  phase: string;
  lockersTotal?: number;
  lockersDone?: number;
  currentLockerPid?: number;
  blocksTotal?: bigint;
  blocksDone?: bigint;
  tuplesTotal?: bigint;
  tuplesDone?: bigint;
  partitionsTotal?: bigint;
  partitionsDone?: bigint;
}
const encoder = new TextEncoder();
/** PostgreSQL-like datum widths, without pretending the portable heap uses PostgreSQL pages. */
export function datumWidth(type: TypeId, value: Datum): number {
  if (value === null) return 0;
  if (["bool", "char"].includes(type)) return 1;
  if (type === "int2") return 2;
  if (["int4", "oid", "float4", "date", "regclass", "regtype"].includes(type)) return 4;
  if (["int8", "float8", "timestamp", "timestamptz", "time", "money"].includes(type)) return 8;
  if (["uuid", "interval"].includes(type)) return 16;
  if (typeof value === "string") return encoder.encode(value).length + (encoder.encode(value).length < 126 ? 1 : 4);
  if (value instanceof Uint8Array) return value.byteLength + 4;
  if (typeof value === "object")
    return encoder.encode(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v))).length + 4;
  return 8;
}
export function tableBytes(table: TableData): number {
  let bytes = 0;
  for (let i = 0; i < table.rowCount(); i++) {
    const row = table.rowAt(i);
    const width = table.columns.reduce((sum, col, n) => sum + datumWidth(col.type.id, row[n] ?? null), 0);
    bytes += Math.ceil((24 + width) / 8) * 8 + 4;
  }
  return Math.ceil(bytes / 8168) * 8192;
}
export function indexRowCount(ctx: EngineCtx, table: TableData, index: IndexMeta): number {
  if (!index.where) return table.rowCount();
  const env = { ctx, params: null, ctes: new Map(), outer: null };
  const cols = table.columns.map((c) => ({ name: c.name, type: c.type.id, table: table.name }));
  let count = 0;
  for (let i = 0; i < table.rowCount(); i++) {
    if (
      evalAsPredicate(ctx, "WHERE", evalExpr(ctx, makeEvalScope(env, new RowScope(cols, table.rowAt(i))), index.where))
    )
      count++;
  }
  return count;
}
export function indexBytes(ctx: EngineCtx, table: TableData, index: IndexMeta): number {
  const count = indexRowCount(ctx, table, index);
  let width = 8;
  for (const key of index.columns) {
    const at = key.column === null ? -1 : table.columnIndex(key.column);
    const col = table.columns[at];
    width += col
      ? (ctx.state.tableStats.get(table.oid)?.columns?.get(col.name)?.avgWidth ??
        datumWidth(col.type.id, (table.rowCount() ? table.rowAt(0)[at] : 0) ?? 0))
      : 16;
  }
  // metapage + root/leaf pages; repeated keys use btree posting lists.
  const first = index.columns[0]?.column;
  const stats = first ? ctx.state.tableStats.get(table.oid)?.columns?.get(first) : undefined;
  const distinct = stats ? (stats.nDistinct > 0 ? stats.nDistinct : -stats.nDistinct * table.rowCount()) : count;
  const bytes =
    !index.unique && index.columns.length === 1 && distinct < count / 2
      ? distinct * (width + 8) + count * 6
      : count * (Math.ceil(width / 8) * 8 + 4);
  return (1 + Math.max(1, Math.ceil(bytes / (8168 * 0.9)))) * 8192;
}
export function analyzeColumn(ctx: EngineCtx, table: TableData, at: number): ColumnStatistics {
  const type = table.columns[at]!.type.id;
  const values: Array<{ value: Datum; position: number }> = [];
  const frequencies = new Map<string, { value: Datum; count: number }>();
  let bytes = 0;
  for (let i = 0; i < table.rowCount(); i++) {
    const value = table.rowAt(i)[at] ?? null;
    if (value === null) continue;
    values.push({ value, position: values.length });
    bytes += datumWidth(type, value);
    const key = datumKey(type, value),
      hit = frequencies.get(key);
    if (hit) hit.count++;
    else frequencies.set(key, { value, count: 1 });
  }
  const sorted = values.slice().sort((a, b) => datumCompare(type, a.value, b.value, ctx));
  const n = values.length,
    total = table.rowCount(),
    distinct = frequencies.size;
  const common = [...frequencies.values()]
    .filter((v) => v.count > 1)
    .sort((a, b) => b.count - a.count || datumCompare(type, a.value, b.value, ctx))
    .slice(0, 100);
  const keys = new Set(common.map((v) => datumKey(type, v.value)));
  const rest = sorted.filter((v) => !keys.has(datumKey(type, v.value)));
  const histogram =
    rest.length > 1
      ? Array.from(
          { length: Math.min(101, rest.length) },
          (_, i) => rest[Math.floor((i * (rest.length - 1)) / (Math.min(101, rest.length) - 1))]!.value,
        )
      : null;
  let correlation: number | null = null;
  if (n > 1) {
    const mean = (n - 1) / 2;
    const covariance = sorted.reduce((sum, v, i) => sum + (v.position - mean) * (i - mean), 0);
    correlation = Math.fround(covariance / ((n * (n * n - 1)) / 12));
  }
  return {
    type,
    nullFrac: total ? Math.fround((total - n) / total) : 0,
    avgWidth: n ? Math.round(bytes / n) : 0,
    nDistinct: distinct > total * 0.1 ? -distinct / (total || 1) : distinct,
    mostCommonVals: common.length ? common.map((v) => v.value) : null,
    mostCommonFreqs: common.length ? common.map((v) => Math.fround(v.count / (total || 1))) : null,
    histogramBounds: histogram,
    correlation,
  };
}
