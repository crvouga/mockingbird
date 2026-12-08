/**
 * The statistics `pg_stat_statements` reports (#961): one entry per distinct normalized statement,
 * keyed like PostgreSQL by role, database and statement. PostgreSQL keeps them in shared memory,
 * which is why they survive a ROLLBACK; here they live on the engine state and a rollback leaves
 * them alone too.
 *
 * Timing follows the engine's clock, not the host's: execution time is the difference of the
 * database clock around the statement, so under the default fixed clock every duration is `0` and
 * the view is deterministic. A database created with `now: "system"` reports wall time. Buffer, WAL,
 * JIT and planning counters belong to storage and planner internals this engine does not have, and
 * read `0`.
 *
 * @module
 */
import type { Statement } from "../ast/nodes.ts";
import { normalizeQueryText, queryFingerprintText } from "./query-normalize.ts";

export interface StatementStatsEntry {
  readonly userid: number;
  readonly dbid: number;
  readonly queryid: bigint;
  /** the normalized text of the first statement that landed in this entry */
  readonly query: string;
  calls: number;
  rows: number;
  /** milliseconds */
  totalExecTime: number;
  minExecTime: number;
  maxExecTime: number;
  /** sum of squared deviations from the mean (Welford), for `stddev_exec_time` */
  m2: number;
  /** PG-epoch UTC microseconds */
  statsSince: bigint;
  minmaxStatsSince: bigint;
}

export class StatementStats {
  readonly entries = new Map<string, StatementStatsEntry>();
  /** `pg_stat_statements_info.dealloc`: entries evicted because the table was full (never, here) */
  dealloc = 0;
  /** `pg_stat_statements_info.stats_reset`: PG-epoch UTC microseconds */
  statsReset: bigint;
  /** the normalized text of each PREPAREd statement: EXECUTE is counted under it */
  readonly prepared = new Map<string, string>();

  constructor(now: bigint) {
    this.statsReset = now;
  }
}

/**
 * Statements whose constants are replaced by `$n`: queries, DML and the utility statements
 * PostgreSQL 18 jumbles (EXPLAIN, CREATE TABLE AS / CREATE MATERIALIZED VIEW AS, CALL, SET). Any
 * other utility statement keeps its text as the client sent it.
 */
const NORMALIZED: ReadonlySet<string> = new Set([
  "select",
  "insert",
  "update",
  "delete",
  "merge",
  "explain",
  "create_table_as",
  "call",
  "set",
]);

/** Utility statements that report the rows they handled (CREATE TABLE AS, COPY); others report 0. */
const UTILITY_WITH_ROWS: ReadonlySet<string> = new Set(["create_table_as", "copy"]);
const QUERY_STATEMENTS: ReadonlySet<string> = new Set(["select", "insert", "update", "delete", "merge"]);

/** FNV-1a over the fingerprint, as a signed 64-bit `queryid` (never 0, which means "none"). */
function queryId(fingerprint: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(fingerprint)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const signed = BigInt.asIntN(64, hash);
  return signed === 0n ? 1n : signed;
}

export interface StatementRecord {
  /** The statement text the client sent (a script's statements one at a time). */
  readonly sql: string;
  readonly stmt: Statement;
  readonly userid: number;
  readonly dbid: number;
  /** rows returned or affected, as the command tag counts them */
  readonly rowCount: number;
  readonly execMs: number;
  /** PG-epoch UTC microseconds */
  readonly now: bigint;
}

/** Add one finished statement to `stats`. */
export function recordStatement(stats: StatementStats, record: StatementRecord): void {
  const stmt = record.stmt;
  let type: string = stmt.type;
  let query: string;
  if (stmt.type === "prepare") {
    // PREPARE itself is not counted; each EXECUTE of it is, under the text of the PREPARE statement
    stats.prepared.set(stmt.name, normalizeQueryText(record.sql, true));
    return;
  }
  if (stmt.type === "deallocate") {
    if (stmt.name === null) stats.prepared.clear();
    else stats.prepared.delete(stmt.name);
    return;
  }
  if (stmt.type === "execute") {
    const prepared = stats.prepared.get(stmt.name);
    if (prepared === undefined) return;
    query = prepared;
    type = "select";
  } else {
    // \`SET TIME ZONE 'UTC'\` and \`SET x TO DEFAULT\` keep their text in PostgreSQL's view
    const timeZone = type === "set" && /^\s*set\s+(local\s+|session\s+)?time\s+zone\b/i.test(record.sql);
    const materializedView = stmt.type === "create_view" && stmt.materialized;
    const normalize = (NORMALIZED.has(type) || materializedView) && !timeZone;
    query = normalizeQueryText(record.sql, normalize);
  }
  const fingerprint = queryFingerprintText(query);
  const key = `${record.userid}\u0000${record.dbid}\u0000${fingerprint}`;
  const rows = QUERY_STATEMENTS.has(type) || UTILITY_WITH_ROWS.has(type) ? record.rowCount : 0;
  let entry = stats.entries.get(key);
  if (!entry) {
    entry = {
      userid: record.userid,
      dbid: record.dbid,
      queryid: queryId(fingerprint),
      query,
      calls: 0,
      rows: 0,
      totalExecTime: 0,
      minExecTime: record.execMs,
      maxExecTime: record.execMs,
      m2: 0,
      statsSince: record.now,
      minmaxStatsSince: record.now,
    };
    stats.entries.set(key, entry);
  }
  // Welford: the mean before this call, then the running sum of squared deviations
  const meanBefore = entry.calls === 0 ? 0 : entry.totalExecTime / entry.calls;
  entry.calls++;
  entry.rows += rows;
  entry.totalExecTime += record.execMs;
  entry.minExecTime = Math.min(entry.minExecTime, record.execMs);
  entry.maxExecTime = Math.max(entry.maxExecTime, record.execMs);
  entry.m2 += (record.execMs - meanBefore) * (record.execMs - entry.totalExecTime / entry.calls);
}

/** `pg_stat_statements_reset(userid, dbid, queryid, minmax_only)`; 0 matches everything. */
export function resetStatements(
  stats: StatementStats,
  filter: { userid: number; dbid: number; queryid: bigint; minmaxOnly: boolean },
  now: bigint,
): void {
  const matches = (e: StatementStatsEntry): boolean =>
    (filter.userid === 0 || e.userid === filter.userid) &&
    (filter.dbid === 0 || e.dbid === filter.dbid) &&
    (filter.queryid === 0n || e.queryid === filter.queryid);
  const everything = filter.userid === 0 && filter.dbid === 0 && filter.queryid === 0n;
  for (const [key, entry] of [...stats.entries]) {
    if (!matches(entry)) continue;
    if (filter.minmaxOnly) {
      entry.minExecTime = 0;
      entry.maxExecTime = 0;
      entry.minmaxStatsSince = now;
    } else stats.entries.delete(key);
  }
  if (everything && !filter.minmaxOnly) stats.statsReset = now;
}
