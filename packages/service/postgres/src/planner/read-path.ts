import type { Expr, OrderByItem } from "../ast/nodes.ts";
import { uniqueKeyOf, uniqueSpecsFor } from "../constraints/enforce.ts";
import type { ExecEnv } from "../executor/relation.ts";
import { RowScope } from "../executor/relation.ts";
import { evalPredicate, evalScalar } from "../executor/select.ts";
import { indexStoreFor } from "../indexes/maintain.ts";
import {
  datumWidth,
  readIndexRevision,
  recordIndexUsage,
  relationUsage,
  usageTrackingEnabled,
} from "../schema/statistics.ts";
import type { IndexMeta, TableData } from "../storage/database-state.ts";
import { castTo } from "../types/cast.ts";
import { compareText } from "../types/collation.ts";
import { datumCompare, datumKey } from "../types/compare.ts";
import type { Datum, TypeId } from "../types/value.ts";
import { conjunctions } from "./access.ts";

export interface ReadPath {
  kind: "Seq Scan" | "Index Scan" | "Bitmap Heap Scan";
  index?: IndexMeta;
  rows: number;
  cost: number;
  startup: number;
  width: number;
  conditions: Bound[];
  ordered: boolean;
  searches: number;
}
function compareKey(env: ExecEnv, type: TypeId, a: Datum, b: Datum): number {
  return ["text", "varchar", "bpchar", "name"].includes(type) && typeof a === "string" && typeof b === "string"
    ? compareText(env.ctx.state, a, b)
    : datumCompare(type, a, b, env.ctx);
}
interface Bound {
  column: string;
  op: string;
  values: Datum[];
  type: TypeId;
}
const literals = new Set(["number_lit", "string_lit", "bool_lit", "null_lit", "param"]);
function bound(env: ExecEnv, table: TableData, alias: string, expression: Expr): Bound | null {
  let column: Expr, op: string, exprs: Expr[];
  if (expression.type === "binop" && ["=", ">", ">=", "<", "<="].includes(expression.op)) {
    column = expression.left.type === "colref" ? expression.left : expression.right;
    exprs = [column === expression.left ? expression.right : expression.left];
    op =
      column === expression.left
        ? expression.op
        : { ">": "<", ">=": "<=", "<": ">", "<=": ">=", "=": "=" }[expression.op]!;
  } else if (expression.type === "in_expr" && !expression.not && expression.list) {
    column = expression.left;
    exprs = expression.list;
    op = "in";
  } else return null;
  if (
    column.type !== "colref" ||
    column.parts.length > 2 ||
    (column.parts.length === 2 && column.parts[0] !== alias) ||
    exprs.some((e) => !literals.has(e.type))
  )
    return null;
  const name = column.parts.at(-1)!;
  const col = table.columns.find((c) => c.name === name);
  if (!col || col.domain || col.collate) return null;
  const input = exprs.map((expr) => evalScalar(env, null, expr));
  if (
    ["int2", "int4", "int8", "oid"].includes(col.type.id) &&
    input.some((v) => v.t !== col.type.id && v.t !== "unknown" && v.v !== null && !Number.isInteger(Number(v.v)))
  )
    return null;
  let values: Datum[];
  try {
    values = input.map((value) => castTo(env.ctx, value, col.type.id, { explicit: true }).v);
  } catch {
    return null;
  } // The ordinary comparison handles widening and reports invalid operands.

  return { column: name, op, values, type: col.type.id };
}
function satisfies(env: ExecEnv, value: Datum, b: Bound): boolean {
  if (value === null) return false;
  return b.values.some((v) => {
    if (v === null) return false;
    const c = compareKey(env, b.type, value, v);
    return b.op === "=" || b.op === "in"
      ? c === 0
      : b.op === ">"
        ? c > 0
        : b.op === ">="
          ? c >= 0
          : b.op === "<"
            ? c < 0
            : c <= 0;
  });
}
function implies(env: ExecEnv, table: TableData, alias: string, predicates: Expr[], partial: Expr | null): boolean {
  if (!partial) return true;
  return conjunctions(partial).every((p) => {
    if (predicates.some((q) => JSON.stringify(q) === JSON.stringify(p))) return true;
    const wanted = bound(env, table, alias, p);
    if (!wanted) return false;
    return predicates.some((q) => {
      const given = bound(env, table, alias, q);
      if (!given || given.column !== wanted.column) return false;
      if (given.op === "=" || given.op === "in") return given.values.every((v) => satisfies(env, v, wanted));
      if (given.values[0] === null || wanted.values[0] === null) return false;
      const cmp = compareKey(env, wanted.type, given.values[0]!, wanted.values[0]!);
      if (given.op === ">" || given.op === ">=")
        return (
          (wanted.op === ">" || wanted.op === ">=") &&
          (cmp > 0 || (cmp === 0 && (given.op === ">" || wanted.op === ">=")))
        );
      if (given.op === "<" || given.op === "<=")
        return (
          (wanted.op === "<" || wanted.op === "<=") &&
          (cmp < 0 || (cmp === 0 && (given.op === "<" || wanted.op === "<=")))
        );
      return false;
    });
  });
}
export function chooseReadPath(
  env: ExecEnv,
  table: TableData,
  alias: string,
  where: Expr | null,
  order: readonly OrderByItem[] = [],
  hypothetical = false,
): ReadPath {
  const state = env.ctx.state,
    stats = state.tableStats.get(table.oid),
    count = table.rowCount();
  const width = table.columns.reduce(
    (sum, c, i) =>
      sum + (stats?.columns?.get(c.name)?.avgWidth ?? datumWidth(c.type.id, (count ? table.rowAt(0)[i] : 0) ?? 0)),
    0,
  );
  const pages = Math.max(1, stats?.pages ?? Math.ceil((count * (24 + width + 4)) / 8168));
  const seq: ReadPath = {
    kind: "Seq Scan",
    rows: where ? Math.max(1, Math.round(count * 0.5)) : count,
    cost: pages + count * (where ? 0.0125 : 0.01),
    startup: 0,
    width,
    conditions: [],
    ordered: false,
    searches: 1,
  };
  const terms = where ? conjunctions(where) : [];
  const bounds = terms.map((p) => bound(env, table, alias, p)).filter((p): p is Bound => p !== null);
  const indexes = [
    ...(state.schemas.get(table.schema)?.indexesOn(table.name) ?? []),
    ...(hypothetical ? [...state.hypotheticalIndexes.values()].filter((i) => i.tableOid === table.oid) : []),
  ];
  let best = seq;
  for (const index of indexes) {
    if (
      index.valid === false ||
      !["btree", "hash"].includes(index.method ?? "btree") ||
      index.columns.some((k) => !k.column || k.opclass) ||
      !implies(env, table, alias, terms, index.where)
    )
      continue;
    const first = index.columns[0]?.column;
    const usable = bounds.filter(
      (b) => b.column === first && ((index.method ?? "btree") !== "hash" || b.op === "=" || b.op === "in"),
    );
    const ordered =
      order.length > 0 &&
      order.every((o, i) => o.expr.type === "colref" && o.expr.parts.at(-1) === index.columns[i]?.column);
    if (!usable.length && !ordered) continue;
    const cs = first ? stats?.columns?.get(first) : undefined;
    const distinct = cs ? (cs.nDistinct < 0 ? -cs.nDistinct * count : cs.nDistinct) : 200;
    let estimate = count;
    const equality = usable.find((b) => b.op === "=" || b.op === "in");
    if (equality)
      estimate = Math.max(1, count / Math.max(1, distinct)) * equality.values.filter((v) => v !== null).length;
    else if (usable.length) {
      if (cs?.histogramBounds?.length)
        estimate =
          (count * cs.histogramBounds.filter((v) => usable.every((b) => satisfies(env, v, b))).length) /
          cs.histogramBounds.length;
      else estimate = count * (usable.length > 1 ? 0.05 : 0.333333);
    }
    if (index.unique && index.columns.every((k) => bounds.some((b) => b.column === k.column && b.op === "=")))
      estimate = 1;
    estimate = Math.min(count, Math.max(1, estimate));
    const bitmap =
      estimate > 8 &&
      Math.abs(cs?.correlation ?? 0) < 0.7 &&
      !ordered &&
      state.getSetting("enable_bitmapscan") !== "off";
    if (!bitmap && state.getSetting("enable_indexscan") === "off") continue;
    const cost =
      (bitmap
        ? 4 + estimate * 0.0125 + pages * Math.min(1, (estimate / Math.max(1, count)) * 4)
        : 4 + estimate * (Math.abs(cs?.correlation ?? 0) > 0.7 ? 0.015 : 0.03)) * (index.where ? 0.9 : 1);
    if (
      cost < best.cost ||
      (index.unique && estimate === 1) ||
      state.getSetting("enable_seqscan") === "off" ||
      (ordered && !where)
    )
      best = {
        kind: bitmap ? "Bitmap Heap Scan" : "Index Scan",
        index,
        rows: Math.round(estimate),
        cost,
        startup: bitmap ? 4 + estimate * 0.005 : 0.28,
        width,
        conditions: usable,
        ordered,
        searches: 1,
      };
  }
  return best;
}
interface Entry {
  value: Datum;
  row: number;
}
interface CachedIndex {
  revision: number;
  count: number;
  meta: IndexMeta;
  entries: Entry[];
}
const caches = new WeakMap<TableData, Map<string, CachedIndex>>();

/** Point reads reuse the stores maintained by DML, including across copy-on-write forks. */
function maintainedPointRows(env: ExecEnv, table: TableData, path: ReadPath): number[] | null {
  const index = path.index!;
  const equality = path.conditions.find((b) => b.op === "=" || b.op === "in");
  if (!index.unique || index.where || index.columns.length !== 1 || !equality) return null;
  const spec = uniqueSpecsFor(env, table).find(
    (candidate) =>
      candidate.name === index.name && !candidate.where && candidate.keys.length === 1 && !candidate.keys[0]!.expr,
  );
  if (!spec) return null;
  const values = [
    ...new Map(
      equality.values
        .filter((value) => value !== null && path.conditions.every((b) => satisfies(env, value, b)))
        .map((value) => [datumKey(equality.type, value), value]),
    ).values(),
  ];
  if (path.ordered) values.sort((a, b) => compareKey(env, equality.type, a, b));
  const probe: Datum[] = table.columns.map(() => null);
  const store = indexStoreFor(env, table, spec);
  const hits: number[] = [];
  for (const value of values) {
    probe[spec.keys[0]!.colIdx] = value;
    const key = uniqueKeyOf(env, table, spec, probe);
    if (key !== null) hits.push(...store.lookup(key));
  }
  return hits;
}

/** A lazily built, sorted secondary index; mutations invalidate it through the write counters. */
export function readIndexRows(env: ExecEnv, table: TableData, path: ReadPath): number[] {
  const pointRows = maintainedPointRows(env, table, path);
  if (pointRows !== null) return recordRead(env, table, path, pointRows);
  const index = path.index!;
  const at = table.columnIndex(index.columns[0]!.column!);
  const type = table.columns[at]!.type.id;
  const revision = readIndexRevision(table);
  let cache = caches.get(table);
  if (!cache) {
    cache = new Map();
    caches.set(table, cache);
  }
  let saved = cache.get(index.name);
  if (!saved || saved.revision !== revision || saved.count !== table.rowCount() || saved.meta !== index) {
    const entries: Entry[] = [];
    const columns = table.columns.map((c) => ({ name: c.name, type: c.type.id, table: table.name }));
    for (let i = 0; i < table.rowCount(); i++) {
      const row = table.rowAt(i);
      if (index.where && !evalPredicate(env, new RowScope(columns, row), index.where)) continue;
      entries.push({ value: row[at] ?? null, row: i });
    }
    entries.sort((a, b) =>
      a.value === null ? (b.value === null ? 0 : 1) : b.value === null ? -1 : compareKey(env, type, a.value, b.value),
    );
    saved = { revision, count: table.rowCount(), meta: index, entries };
    cache.set(index.name, saved);
  }
  const entries = saved.entries;
  const lower = (value: Datum, inclusive: boolean) => {
    let l = 0,
      r = entries.length;
    while (l < r) {
      const m = (l + r) >>> 1,
        v = entries[m]!.value,
        c = v === null ? 1 : compareKey(env, type, v, value);
      if (c < 0 || (c === 0 && !inclusive)) l = m + 1;
      else r = m;
    }
    return l;
  };
  const upper = (value: Datum, inclusive: boolean) => lower(value, !inclusive);
  const equality = path.conditions.find((b) => b.op === "=" || b.op === "in");
  let candidates: Entry[];
  if (equality) {
    const unique = new Map(equality.values.filter((v) => v !== null).map((v) => [datumKey(type, v), v]));
    candidates = [...unique.values()].flatMap((v) => entries.slice(lower(v, true), upper(v, true)));
  } else {
    let start = 0,
      end = entries.length;
    for (const b of path.conditions) {
      const v = b.values[0];
      if (v === null || v === undefined) {
        end = 0;
        break;
      }
      if (b.op === ">" || b.op === ">=") start = Math.max(start, lower(v, b.op === ">="));
      if (b.op === "<" || b.op === "<=") end = Math.min(end, upper(v, b.op === "<="));
    }
    candidates = entries.slice(start, Math.max(start, end));
  }
  const hits = candidates.filter((e) => path.conditions.every((b) => satisfies(env, e.value, b))).map((e) => e.row);
  return recordRead(env, table, path, hits);
}

function recordRead(env: ExecEnv, table: TableData, path: ReadPath, hits: number[]): number[] {
  // Unordered SQL sources retain the engine's heap order, including volatile projection evaluation.
  if (!path.ordered || path.kind === "Bitmap Heap Scan") hits.sort((a, b) => a - b);
  recordIndexUsage(
    env.ctx.state,
    path.index!,
    hits.length,
    path.kind === "Bitmap Heap Scan" ? 0 : hits.length,
    path.searches,
  );
  if (path.kind === "Bitmap Heap Scan" && usageTrackingEnabled(env.ctx.state)) {
    // Bitmap heap fetches count for the table, not the individual index.
    const stats = relationUsage(env.ctx.state.usageStats.tables, table.oid);
    stats.tuplesFetched += BigInt(hits.length);
  }
  return hits;
}
