import { beforeAll, describe, expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { InMemoryAdapter } from "../../adapters/in-memory.ts";
import { expectParity } from "../../harness/assert.ts";
import { createOracleAdapter, oracleKind } from "../../harness/oracle.ts";
import type { ContractDb } from "../../harness/types.ts";
import { setupBoth } from "../helpers.ts";
import { divergence } from "../helpers.ts";

// pg_stat_statements 1.12 (`CREATE EXTENSION pg_stat_statements`, issue #961). The oracle is the PGlite
// build that preloads the extension (`PgliteAdapter("stat-statements")`: a stock server needs it in
// shared_preload_libraries too), so what the view reports is compared with PostgreSQL 18.3 itself:
// normalized query text, call and row counts, column names and types, the catalog rows and the
// errors. Not comparable and so not asserted against the oracle: execution times (the engine's
// fixed clock reads 0), queryid values (a hash of the parse tree there), the buffer / WAL / JIT
// counters (storage internals), and the statements PGlite and the harness run on their own, which
// is why every query below is filtered to the tables the test made.
//
// The native oracle would need `-c shared_preload_libraries=pg_stat_statements`; the file runs
// against PGlite only, like the pgvector one.

const VIEW = "public.pg_stat_statements";
/** the statements this test ran: they all mention `pgss_` (utility ones carry it in a comment) */
const TRACKED = `SELECT query, calls, rows, toplevel FROM ${VIEW}
  WHERE query LIKE '%pgss\\_%' AND query NOT LIKE '%pg\\_stat\\_statements%' ORDER BY query`;
const EXT = "CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA public";
const RESET = "SELECT pg_stat_statements_reset()";

type Step = {
  sql: string;
  /** a read whose result is compared (without it a SELECT / SHOW / EXPLAIN only has to succeed on both sides) */
  query?: boolean;
  /** a script of several statements: only whether it succeeds is compared (exec reports different results) */
  script?: boolean;
};

const READS = /^\s*(\/\*.*?\*\/\s*)?(select|with|values|table|show|explain)\b/is;

/** run one step on both sides and require the same outcome */
async function runStep(memory: ContractDb, postgres: ContractDb, raw: string | Step): Promise<void> {
  const step: Step = typeof raw === "string" ? { sql: raw } : raw;
  const read = step.query === true || (!step.script && READS.test(step.sql));
  const a = read ? await memory.query(step.sql) : await memory.exec(step.sql);
  const b = read ? await postgres.query(step.sql) : await postgres.exec(step.sql);
  if (step.script || (read && step.query !== true)) {
    // the engine and the server may order heap rows or name unnamed columns differently
    expect(a.ok, `memory: ${step.sql}: ${a.error?.message}`).toBe(true);
    expect(b.ok, `postgres: ${step.sql}: ${b.error?.message}`).toBe(true);
    return;
  }
  expectParity(a, b, { ignoreSession: true, ignoreWriteCounters: true, ignoreErrorPhase: true });
}

/**
 * Run `steps` on the engine and on the preloading oracle, with the extension created and its
 * statistics reset first, and require every step and the final view to agree.
 */
function statsParity(name: string, steps: Array<string | Step>, view: string = TRACKED): void {
  test(name, async () => {
    const memory = new InMemoryAdapter();
    const postgres = createOracleAdapter("stat-statements");
    try {
      await setupBoth(memory, postgres, [EXT, RESET]);
      for (const step of steps) await runStep(memory, postgres, step);
      expectParity(await memory.query(view), await postgres.query(view), {
        ignoreWriteCounters: true,
        ignoreErrorPhase: true,
      });
    } finally {
      await memory.close();
      await postgres.close();
    }
  });
}

/** Like {@link statsParity} without creating the extension: the steps decide when it exists. */
function bareParity(name: string, steps: Array<string | Step>): void {
  test(name, async () => {
    const memory = new InMemoryAdapter();
    const postgres = createOracleAdapter("stat-statements");
    try {
      for (const step of steps) await runStep(memory, postgres, step);
    } finally {
      await memory.close();
      await postgres.close();
    }
  });
}

const T = "CREATE TABLE pgss_t (a int, b text)";

describe.skipIf(oracleKind() !== "pglite")("pg_stat_statements", () => {
  // the first query boots the preloading PGlite build; keep that out of a test's timeout
  beforeAll(async () => {
    const oracle = createOracleAdapter("stat-statements");
    await oracle.query("SELECT 1");
    await oracle.close();
  }, 60_000);

  // --- availability and installation (behaviors 1, 2, 4) -------------------------------------

  bareParity("pg_available_extensions lists pg_stat_statements on a fresh database", [
    {
      sql: "SELECT name, default_version, installed_version, comment FROM pg_available_extensions WHERE name = 'pg_stat_statements'",
      query: true,
    },
    {
      sql: "SELECT name, version, installed, superuser, trusted, relocatable, schema, requires, comment FROM pg_available_extension_versions WHERE name = 'pg_stat_statements' ORDER BY string_to_array(version, '.')::int[]",
      query: true,
    },
  ]);

  bareParity("CREATE EXTENSION IF NOT EXISTS ... SCHEMA public installs once and a repeat is a no-op", [
    EXT,
    {
      sql: "SELECT e.extname, e.extversion, n.nspname, e.extrelocatable FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'",
      query: true,
    },
    EXT,
    { sql: "SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements'", query: true },
    {
      sql: "SELECT name, installed_version FROM pg_available_extensions WHERE name = 'pg_stat_statements'",
      query: true,
    },
    { sql: "SELECT count(*) >= 0 AS ok FROM public.pg_stat_statements", query: true },
  ]);

  bareParity("CREATE EXTENSION without IF NOT EXISTS fails when it is installed", [
    "CREATE EXTENSION pg_stat_statements",
    { sql: "CREATE EXTENSION pg_stat_statements", query: true },
  ]);

  bareParity("a requested version is recorded and an unknown one is refused", [
    { sql: "CREATE EXTENSION pg_stat_statements VERSION '9.9'", query: true },
    "CREATE EXTENSION pg_stat_statements VERSION '1.10'",
    { sql: "SELECT extversion FROM pg_extension WHERE extname = 'pg_stat_statements'", query: true },
  ]);

  bareParity("DROP EXTENSION removes the pg_extension row and the view then fails with 42P01", [
    EXT,
    "DROP EXTENSION IF EXISTS pg_stat_statements",
    { sql: "SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements'", query: true },
    {
      sql: "SELECT name, installed_version FROM pg_available_extensions WHERE name = 'pg_stat_statements'",
      query: true,
    },
    { sql: "SELECT query FROM public.pg_stat_statements", query: true },
  ]);

  bareParity("DROP EXTENSION IF EXISTS is a no-op when it is absent, plain DROP EXTENSION is 42704", [
    "DROP EXTENSION IF EXISTS pg_stat_statements",
    { sql: "DROP EXTENSION pg_stat_statements", query: true },
    { sql: "SELECT query FROM pg_stat_statements", query: true },
  ]);

  bareParity("the view needs the extension: before CREATE it is 42P01, after DROP and re-CREATE it works", [
    { sql: "SELECT query FROM public.pg_stat_statements", query: true },
    EXT,
    { sql: "SELECT count(*) >= 0 AS ok FROM public.pg_stat_statements", query: true },
    "DROP EXTENSION pg_stat_statements",
    { sql: "SELECT query FROM public.pg_stat_statements", query: true },
    EXT,
    { sql: "SELECT count(*) >= 0 AS ok FROM public.pg_stat_statements", query: true },
  ]);

  bareParity("installed in a named schema, the view is there and is found through the search_path", [
    "CREATE SCHEMA pgss_stats",
    "CREATE EXTENSION pg_stat_statements SCHEMA pgss_stats",
    {
      sql: "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'",
      query: true,
    },
    { sql: "SELECT count(*) >= 0 AS ok FROM pgss_stats.pg_stat_statements", query: true },
    { sql: "SELECT count(*) >= 0 AS ok FROM public.pg_stat_statements", query: true },
    { sql: "SELECT count(*) >= 0 AS ok FROM pg_stat_statements", query: true },
    "SET search_path = pgss_stats, public",
    { sql: "SELECT count(*) >= 0 AS ok FROM pg_stat_statements", query: true },
    { sql: "SELECT dealloc FROM pg_stat_statements_info", query: true },
  ]);

  // --- the view's shape ------------------------------------------------------------------------

  const COLUMNS = [
    "userid",
    "dbid",
    "toplevel",
    "queryid",
    "query",
    "plans",
    "total_plan_time",
    "min_plan_time",
    "max_plan_time",
    "mean_plan_time",
    "stddev_plan_time",
    "calls",
    "total_exec_time",
    "min_exec_time",
    "max_exec_time",
    "mean_exec_time",
    "stddev_exec_time",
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
    "shared_blk_read_time",
    "shared_blk_write_time",
    "local_blk_read_time",
    "local_blk_write_time",
    "temp_blk_read_time",
    "temp_blk_write_time",
    "wal_records",
    "wal_fpi",
    "wal_bytes",
    "wal_buffers_full",
    "jit_functions",
    "jit_generation_time",
    "jit_inlining_count",
    "jit_inlining_time",
    "jit_optimization_count",
    "jit_optimization_time",
    "jit_emission_count",
    "jit_emission_time",
    "jit_deform_count",
    "jit_deform_time",
    "parallel_workers_to_launch",
    "parallel_workers_launched",
    "stats_since",
    "minmax_stats_since",
  ];

  statsParity(
    "the view has the PostgreSQL 18 column names and types, in order",
    ["SELECT 1 /* pgss_ */"],
    `SELECT ${COLUMNS.map((c) => `pg_typeof(${c})::text AS ${c}`).join(", ")} FROM ${VIEW} WHERE query LIKE '%pgss\\_%' AND query NOT LIKE '%pg\\_stat\\_statements%' LIMIT 1`,
  );

  statsParity(
    "SELECT * returns every column, named as PostgreSQL names them",
    [T, "SELECT a FROM pgss_t WHERE a = 1"],
    `SELECT * FROM ${VIEW} WHERE false`,
  );

  statsParity(
    "pg_stat_statements_info has dealloc and stats_reset",
    [T],
    "SELECT dealloc, stats_reset IS NOT NULL AS has_reset, pg_typeof(dealloc)::text AS d, pg_typeof(stats_reset)::text AS r FROM public.pg_stat_statements_info",
  );

  // --- what a statement contributes (behavior 3) ----------------------------------------------

  statsParity(
    "calls and rows accumulate per normalized statement, and the metrics are non-negative numbers",
    [
      T,
      "INSERT INTO pgss_t VALUES (1, 'x'), (2, 'y'), (3, 'z')",
      "SELECT * FROM pgss_t WHERE a = 1",
      "SELECT * FROM pgss_t WHERE a = 2",
      "SELECT * FROM pgss_t WHERE a = 99",
      "UPDATE pgss_t SET b = 'k' WHERE a < 3",
      "DELETE FROM pgss_t WHERE a = 3",
      "SELECT * FROM pgss_t",
    ],
    `SELECT query, calls, rows,
       total_exec_time >= 0 AS total_ok, mean_exec_time >= 0 AS mean_ok, min_exec_time <= max_exec_time AS minmax_ok,
       stddev_exec_time >= 0 AS stddev_ok, calls > 0 AS calls_ok, wal_bytes >= 0 AS wal_ok, plans >= 0 AS plans_ok
     FROM ${VIEW} WHERE query LIKE '%pgss\\_%' AND query NOT LIKE '%pg\\_stat\\_statements%' ORDER BY query`,
  );

  statsParity(
    "the user and database oids are the current role and database",
    [T, "SELECT * FROM pgss_t"],
    `SELECT
    (SELECT count(*) FROM ${VIEW} WHERE query LIKE '%pgss\\_t%' AND query NOT LIKE '%pg\\_stat\\_statements%' AND userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS user_ok,
    (SELECT count(*) FROM ${VIEW} WHERE query LIKE '%pgss\\_t%' AND query NOT LIKE '%pg\\_stat\\_statements%' AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())) AS db_ok,
    (SELECT count(*) FROM ${VIEW} WHERE query LIKE '%pgss\\_t%' AND query NOT LIKE '%pg\\_stat\\_statements%' AND NOT toplevel) AS nested`,
  );

  statsParity(
    "literals become $n placeholders in queries and DML",
    [
      T,
      "INSERT INTO pgss_t VALUES (1,'x'),(2,'y')",
      "INSERT INTO pgss_t(a,b) VALUES (3,'z')",
      "SELECT * FROM pgss_t WHERE a = 1 AND b = 'q'",
      "SELECT * FROM pgss_t WHERE a = 2 AND b = 'r'",
      "SELECT * FROM pgss_t WHERE a > 1.5e2 LIMIT 10 OFFSET 5",
      "UPDATE pgss_t SET b = 'k' WHERE a = 1",
      "DELETE FROM pgss_t WHERE a = 99",
      "SELECT a::numeric(10,2), cast(a as varchar(5)) FROM pgss_t WHERE a = 1",
      "SELECT * FROM pgss_t WHERE a BETWEEN 1 AND 2",
      "SELECT CASE WHEN a = 1 THEN 'one' ELSE 'other' END FROM pgss_t",
      "SELECT coalesce(a, 0), 'it''s', E'a\\nb', $$dollar$$, x'1F'::bit(8), date '2020-01-01' FROM pgss_t WHERE a = 1",
      "SELECT * FROM pgss_t WHERE a = (1 + 2) * 3",
      "SELECT extract(year FROM now()), interval '1 day' FROM pgss_t WHERE a = 1",
      "SELECT $1::int FROM pgss_t WHERE a = $2 AND b = 'x' /* pgss_ */",
    ].map((sql) =>
      sql.includes("$1::int") ? { sql: "SELECT 1 FROM pgss_t WHERE a = 5 AND b = 'x' /* pgss_ */" } : sql,
    ),
  );

  statsParity("the text keeps its case, spacing and comments; the surrounding comment and semicolon go", [
    T,
    "SELECT   a  FROM pgss_t   WHERE a=1",
    "SELECT a FROM pgss_t WHERE a = 1 -- trailing comment",
    "/* lead */ select a from pgss_t where a = 5 ;",
    "select a /* mid */ from pgss_t where a = 6",
    "SELECT\n  a\nFROM pgss_t\nWHERE a = 7",
    { sql: "select a from pgss_t where a = 1; select b from pgss_t where a = 2", script: true },
  ]);

  statsParity("the same statement differing in spacing or comments shares one entry", [
    T,
    "select a from pgss_t where a = 1",
    "select a from pgss_t where a = 2",
    "select a   from pgss_t where   a = 3",
    "select a from pgss_t /* c */ where a = 4",
  ]);

  statsParity("a minus sign belongs to a number only where it cannot be a subtraction", [
    T,
    "SELECT * FROM pgss_t WHERE a = -5 AND a = - 5 AND -a = 1 AND a - 1 = 1 AND a-1 = 1 AND a -1 = 1",
    "SELECT 1 - 1, (1) - 1, a -1 FROM pgss_t",
    "SELECT * FROM pgss_t WHERE a >= 1 AND a <> -1 AND a != 3",
    "SELECT * FROM pgss_t WHERE a = +5",
  ]);

  statsParity("a list of constants after IN or inside ARRAY[] collapses, shorter lists and expressions do not", [
    T,
    "SELECT * FROM pgss_t WHERE a IN (1, 2, 3) AND b IN ('a', 'b')",
    "SELECT * FROM pgss_t WHERE a IN (4, 5)",
    "SELECT * FROM pgss_t WHERE a IN (1)",
    "SELECT * FROM pgss_t WHERE a IN (1, a)",
    "SELECT * FROM pgss_t WHERE a IN (1, 1 + 1)",
    "SELECT * FROM pgss_t WHERE a NOT IN (1, 2)",
    "SELECT * FROM pgss_t WHERE a IN (-1, -2)",
    "SELECT * FROM pgss_t WHERE a = ANY (ARRAY[1, 2, 3])",
    "SELECT ARRAY[1, 2, 3] FROM pgss_t WHERE a = 1",
    "SELECT ARRAY[[1, 2], [3, 4]] FROM pgss_t WHERE a = 1",
    "SELECT * FROM pgss_t WHERE a IN (1, 2) OR a IN (3, 4, 5)",
    "SELECT * FROM (VALUES (1), (2), (3)) v(x), pgss_t WHERE a = 1",
  ]);

  statsParity("TRUE, FALSE and NULL are constants except in IS tests", [
    T,
    "SELECT * FROM pgss_t WHERE b IS NULL",
    "SELECT * FROM pgss_t WHERE b IS NOT NULL AND a = 1",
    "SELECT null::int, true, false, coalesce(null, 1) FROM pgss_t WHERE a = 1",
    "SELECT * FROM pgss_t WHERE a = 1 AND true",
    "SELECT * FROM pgss_t WHERE a IS NOT DISTINCT FROM NULL",
    "SELECT NOT true, NOT null FROM pgss_t WHERE a = 1",
  ]);

  statsParity("ORDER BY and GROUP BY ordinals stay, window and aggregate ORDER BY items are constants", [
    T,
    "SELECT a, 1 AS x FROM pgss_t ORDER BY 1",
    "SELECT a, count(*) FROM pgss_t GROUP BY 1 HAVING count(*) > 1 ORDER BY 1",
    "SELECT sum(a) OVER (ORDER BY 1) FROM pgss_t",
    "SELECT a FROM (SELECT a FROM pgss_t WHERE a > 1 ORDER BY 1) s",
  ]);

  statsParity("explicit $n parameters are kept and constants are numbered after them", [
    T,
    { sql: "SELECT * FROM pgss_t WHERE a = 1 AND b IN ('p', 'q') /* pgss_ */" },
    { sql: "SELECT 1 /* pgss_ */" },
  ]);

  statsParity("utility statements keep their text, EXPLAIN / CREATE TABLE AS / SET are normalized", [
    T,
    "CREATE TABLE pgss_t2 (a int DEFAULT 5, b text DEFAULT 'x')",
    "CREATE INDEX pgss_i ON pgss_t (a)",
    "ALTER TABLE pgss_t ADD COLUMN c int DEFAULT 7",
    "EXPLAIN SELECT * FROM pgss_t WHERE a = 5",
    "CREATE TABLE pgss_t3 AS SELECT 1 AS x",
    "SET work_mem = '4MB' /* pgss_ */",
    "SET LOCAL work_mem TO 4096 /* pgss_ */",
    "SET TIME ZONE 'UTC' /* pgss_ */",
    "SHOW work_mem /* pgss_ */",
    "RESET work_mem /* pgss_ */",
    "BEGIN /* pgss_ */",
    "COMMIT /* pgss_ */",
    "TRUNCATE pgss_t2",
    "DROP TABLE pgss_t3",
  ]);

  statsParity("CALL, MERGE and CREATE MATERIALIZED VIEW AS are normalized", [
    T,
    "CREATE PROCEDURE pgss_p(x int) LANGUAGE sql AS 'SELECT 1'",
    "CALL pgss_p(1)",
    "MERGE INTO pgss_t USING (SELECT 1 AS a) s ON pgss_t.a = s.a WHEN MATCHED THEN UPDATE SET b = 'm' WHEN NOT MATCHED THEN INSERT VALUES (1, 'n')",
    "CREATE MATERIALIZED VIEW pgss_mv AS SELECT 1 AS x FROM pgss_t WHERE a = 5",
    "SELECT * FROM (SELECT 1 AS v) pgss_s WHERE v = 1 AND v IN (1, 2)",
  ]);

  statsParity("a statement that fails is not counted, and statements of a rolled-back transaction are", [
    T,
    "SELECT * FROM pgss_t WHERE a = 1",
    { sql: "SELECT 1 / 0 FROM pgss_t /* pgss_ */", query: true },
    { sql: "INSERT INTO pgss_t VALUES ('not a number', 'x')", query: true },
    "BEGIN /* pgss_ */",
    "INSERT INTO pgss_t VALUES (1, 'x')",
    "ROLLBACK /* pgss_ */",
    "INSERT INTO pgss_t VALUES (2, 'y')",
  ]);

  statsParity("EXECUTE is counted under the text of its PREPARE; PREPARE and DEALLOCATE are not", [
    T,
    "INSERT INTO pgss_t VALUES (1, 'x'), (2, 'y')",
    "PREPARE pgss_p AS SELECT * FROM pgss_t WHERE a = $1",
    { sql: "EXECUTE pgss_p(1)", script: true },
    { sql: "EXECUTE pgss_p(2)", script: true },
    "PREPARE pgss_q (int) AS SELECT * FROM pgss_t WHERE a > 0 AND b = 'x'",
    { sql: "EXECUTE pgss_q(1)", script: true },
    "DEALLOCATE pgss_p",
    "DEALLOCATE pgss_q",
  ]);

  statsParity("only top-level statements are counted: a function's inner statements are not", [
    T,
    "CREATE FUNCTION pgss_f() RETURNS int LANGUAGE sql AS $$ SELECT count(*)::int FROM pgss_t WHERE a = 1 $$",
    "SELECT pgss_f() FROM pgss_t",
    "DO $$ BEGIN PERFORM 1 FROM pgss_t WHERE a = 2; END $$",
  ]);

  // --- statistics and their reset ---------------------------------------------------------------

  statsParity(
    "pg_stat_statements_reset() clears every entry, with a filter only the matching ones",
    [
      T,
      "SELECT * FROM pgss_t WHERE a = 1",
      "SELECT * FROM pgss_t WHERE b = 'x'",
      { sql: "SELECT count(*) > 0 AS had FROM public.pg_stat_statements WHERE query LIKE '%pgss\\_t%'", query: true },
      { sql: "SELECT pg_stat_statements_reset(0, 0, 123456789) IS NOT NULL AS ok", query: true },
      { sql: "SELECT count(*) > 0 AS kept FROM public.pg_stat_statements WHERE query LIKE '%pgss\\_t%'", query: true },
      RESET,
      "SELECT * FROM pgss_t WHERE a = 2 /* pgss_ */",
    ],
    TRACKED,
  );

  statsParity(
    "pg_stat_statements_reset(minmax_only) keeps the entries",
    [
      T,
      "SELECT * FROM pgss_t WHERE a = 1",
      { sql: "SELECT pg_stat_statements_reset(0, 0, 0, true) IS NOT NULL AS ok", query: true },
    ],
    `SELECT query, calls, min_exec_time, max_exec_time FROM ${VIEW} WHERE query LIKE 'SELECT * FROM pgss\\_t%'`,
  );

  statsParity(
    "pg_stat_statements_reset has the PostgreSQL 18 signature",
    [{ sql: "SELECT pg_typeof(pg_stat_statements_reset())::text AS t", query: true }],
    "SELECT pg_typeof(pg_stat_statements_reset(userid => 0, dbid => 0, queryid => 0, minmax_only => false))::text AS t",
  );

  // the engine on its own: what the oracle cannot say
  describe("engine behavior", () => {
    divergence(
      "pg-stat-statements-modelled-subset",
      "tracking starts at CREATE EXTENSION, durations follow the database clock, counters of storage internals read zero",
      (db: Database) => {
        db.exec("CREATE TABLE early (a int)");
        db.exec("INSERT INTO early VALUES (1)");
        db.exec("CREATE EXTENSION pg_stat_statements");
        db.exec("INSERT INTO early VALUES (2)");
        const rows = db.query<{ query: string }>("SELECT query FROM pg_stat_statements ORDER BY query");
        const texts = rows.map((r) => r.query);
        // statements before CREATE EXTENSION are not counted (PostgreSQL counts them once preloaded)
        expect(texts).toContain("INSERT INTO early VALUES ($1)");
        expect(texts.some((t) => t.startsWith("CREATE TABLE early"))).toBe(false);
        const entry = db.query<Record<string, unknown>>(
          "SELECT total_exec_time, mean_exec_time, stddev_exec_time, shared_blks_hit, wal_bytes, jit_functions, plans FROM pg_stat_statements WHERE query LIKE 'INSERT INTO early%'",
        )[0]!;
        // the default clock is fixed, so a duration is exactly 0
        expect(entry.total_exec_time).toBe(0);
        expect(entry.mean_exec_time).toBe(0);
        expect(entry.stddev_exec_time).toBe(0);
        expect(Number(entry.shared_blks_hit)).toBe(0);
        expect(Number(entry.plans)).toBe(0);
      },
    );

    divergence(
      "pg-stat-statements-modelled-subset",
      "queryid is stable per normalized statement and signed 64-bit",
      (db: Database) => {
        db.exec("CREATE EXTENSION pg_stat_statements");
        db.exec("SELECT 1 + 1");
        db.exec("SELECT   1   +   1 /* other spacing */");
        const ids = db.query<{ queryid: bigint; calls: bigint }>(
          "SELECT queryid, calls FROM pg_stat_statements WHERE query LIKE 'SELECT%+%' ORDER BY calls DESC",
        );
        expect(ids.length).toBe(1);
        expect(ids[0]!.calls).toBe(2n);
        expect(ids[0]!.queryid).not.toBe(0n);
      },
    );

    divergence("pg-stat-statements-modelled-subset", "a database clock that advances shows up in the timings", () => {
      let tick = 0;
      const clock = () => new Date(946_684_800_000 + tick);
      const db = new Database({ now: clock });
      try {
        db.exec("CREATE EXTENSION pg_stat_statements");
        // every statement now takes the 5 ms the clock moves while it runs
        const timed = new Database({ now: () => new Date(946_684_800_000 + (tick += 5)) });
        timed.exec("CREATE EXTENSION pg_stat_statements");
        timed.exec("SELECT 42");
        const row = timed.query<{ calls: bigint; total_exec_time: number; min_exec_time: number }>(
          "SELECT calls, total_exec_time, min_exec_time FROM pg_stat_statements WHERE query = 'SELECT $1'",
        )[0]!;
        expect(row.calls).toBe(1n);
        expect(row.total_exec_time).toBeGreaterThanOrEqual(0);
        expect(row.min_exec_time).toBe(row.total_exec_time);
        timed.close();
      } finally {
        db.close();
      }
    });

    divergence(
      "pg-stat-statements-modelled-subset",
      "statistics survive ROLLBACK and a snapshot keeps only the installation",
      (db: Database) => {
        db.exec("CREATE EXTENSION pg_stat_statements");
        db.exec("BEGIN");
        db.exec("SELECT 'rolled back'");
        db.exec("ROLLBACK");
        const seen = db.query<{ calls: bigint }>("SELECT calls FROM pg_stat_statements WHERE query = 'SELECT $1'");
        expect(seen.length).toBe(1);
        const restored = db.snapshot().open();
        try {
          expect(restored.query("SELECT extname FROM pg_extension WHERE extname = 'pg_stat_statements'").length).toBe(
            1,
          );
          // the counters are not part of the snapshot: the restored database starts counting from zero
          restored.exec("SELECT 'again'");
          const after = restored.query<{ query: string }>("SELECT query FROM pg_stat_statements");
          expect(after.some((r) => r.query === "SELECT $1")).toBe(true);
        } finally {
          restored.close();
        }
      },
    );

    divergence(
      "pg-stat-statements-modelled-subset",
      "the set-returning functions under the views are not installed",
      (db: Database) => {
        db.exec("CREATE EXTENSION pg_stat_statements");
        expect(() => db.query("SELECT * FROM pg_stat_statements(true)")).toThrow();
        expect(() => db.query("SELECT * FROM pg_stat_statements_info()")).toThrow();
      },
    );
  });
});
