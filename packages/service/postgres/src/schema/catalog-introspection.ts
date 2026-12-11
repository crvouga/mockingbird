import type { Relation } from "../executor/relation.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { databaseCatalogContext } from "../runtime/database-context.ts";
import { type Datum, makeArray, type TypeId } from "../types/value.ts";

export function introspectionRelation(ctx: EngineCtx, name: string): Relation {
  let columns: Array<[string, TypeId]>;
  const rows: Datum[][] = [];
  if (name === "pg_stats") {
    columns = [
      ["schemaname", "name"],
      ["tablename", "name"],
      ["attname", "name"],
      ["inherited", "bool"],
      ["null_frac", "float4"],
      ["avg_width", "int4"],
      ["n_distinct", "float4"],
      ["most_common_vals", "anyarray"],
      ["most_common_freqs", "float4[]"],
      ["histogram_bounds", "anyarray"],
      ["correlation", "float4"],
      ["most_common_elems", "anyarray"],
      ["most_common_elem_freqs", "float4[]"],
      ["elem_count_histogram", "float4[]"],
      ["range_length_histogram", "anyarray"],
      ["range_empty_frac", "float4"],
      ["range_bounds_histogram", "anyarray"],
    ];
    for (const schema of ctx.state.schemas.values())
      for (const table of schema.tables.values()) {
        const statistics = ctx.state.tableStats.get(table.oid);
        for (const [column, s] of statistics?.columns ?? [])
          rows.push([
            schema.name,
            table.name,
            column,
            false,
            s.nullFrac,
            s.avgWidth,
            Math.fround(s.nDistinct),
            s.mostCommonVals ? makeArray(s.type, s.mostCommonVals) : null,
            s.mostCommonFreqs ? makeArray("float4", s.mostCommonFreqs) : null,
            s.histogramBounds ? makeArray(s.type, s.histogramBounds) : null,
            s.correlation,
            null,
            null,
            null,
            null,
            null,
            null,
          ]);
      }
  } else {
    columns = [
      ["pid", "int4"],
      ["datid", "oid"],
      ["datname", "name"],
      ["relid", "oid"],
      ["index_relid", "oid"],
      ["command", "text"],
      ["phase", "text"],
      ["lockers_total", "int8"],
      ["lockers_done", "int8"],
      ["current_locker_pid", "int8"],
      ["blocks_total", "int8"],
      ["blocks_done", "int8"],
      ["tuples_total", "int8"],
      ["tuples_done", "int8"],
      ["partitions_total", "int8"],
      ["partitions_done", "int8"],
    ];
    for (const p of databaseCatalogContext(ctx.state).indexBuilds?.() ?? [])
      rows.push([
        p.pid,
        p.datid,
        p.datname,
        p.relid,
        p.indexRelid,
        p.command,
        p.phase,
        BigInt(p.lockersTotal ?? 0),
        BigInt(p.lockersDone ?? 0),
        BigInt(p.currentLockerPid ?? 0),
        p.blocksTotal ?? 0n,
        p.blocksDone ?? 0n,
        p.tuplesTotal ?? 0n,
        p.tuplesDone ?? 0n,
        p.partitionsTotal ?? 0n,
        p.partitionsDone ?? 0n,
      ]);
  }
  return { columns: columns.map(([name, type]) => ({ name, type, table: name })), rows };
}
