import { expect, test } from "bun:test";
import pg from "pg";
import { serve } from "../../src/wire/index.ts";

/** Native PostgreSQL 18 is required: PGlite does not flush backend activity counters like a server. */
async function pair(
  run: (
    memory: pg.Client,
    native: pg.Client,
    context: { memory: string; native: string; schema: string },
  ) => Promise<void>,
): Promise<void> {
  const oracle = process.env.POSTGRES_MEM_ORACLE_URL;
  if (!oracle) throw new Error("Run bun run test:multisession for the embedded PostgreSQL 18 introspection oracle");
  const server = await serve({ port: 0 }),
    memory = new pg.Client({ connectionString: server.connectionString }),
    native = new pg.Client({ connectionString: oracle });
  const schema = `introspection_${crypto.randomUUID().replaceAll("-", "")}`;
  await memory.connect();
  await native.connect();
  try {
    for (const c of [memory, native]) {
      await c.query(`CREATE SCHEMA ${schema}`);
      await c.query(`SET search_path=${schema},public`);
      await c.query("SET max_parallel_workers_per_gather=0");
    }
    await run(memory, native, { memory: server.connectionString, native: oracle, schema });
  } finally {
    await native.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await memory.end();
    await native.end();
    await server.close();
  }
}
async function both(a: pg.Client, b: pg.Client, sql: string): Promise<void> {
  await a.query(sql);
  await b.query(sql);
}
async function settle(c: pg.Client): Promise<void> {
  await c.query("SELECT pg_stat_force_next_flush()");
  await c.query("SELECT pg_stat_clear_snapshot()");
}
function paths(plan: Record<string, any>): Array<{ node: string; index: string | null }> {
  return [{ node: plan["Node Type"], index: plan["Index Name"] ?? null }, ...(plan.Plans ?? []).flatMap(paths)];
}
test("#998 native PG18 sequence relation allocation, reset and rollback fields", async () =>
  pair(async (a, b) => {
    for (const sql of [
      "CREATE SEQUENCE observed_seq",
      "SELECT nextval('observed_seq')",
      "BEGIN",
      "SELECT nextval('observed_seq')",
      "ROLLBACK",
      "SELECT setval('observed_seq', 41, false)",
      "SELECT nextval('observed_seq')",
      "ALTER SEQUENCE observed_seq RESTART",
    ]) {
      await both(a, b, sql);
      expect((await a.query("SELECT * FROM observed_seq")).rows, sql).toEqual(
        (await b.query("SELECT * FROM observed_seq")).rows,
      );
    }
  }));
test(
  "#1084 native PG18 scan paths, counters, resets, estimates and size bounds",
  async () =>
    pair(async (a, b) => {
      for (const sql of [
        "CREATE TABLE t(k int PRIMARY KEY,u int,payload text)",
        "INSERT INTO t SELECT g,g%10,repeat('x',20) FROM generate_series(1,2000)g",
        "CREATE INDEX t_u ON t(u)",
        "CREATE INDEX t_partial ON t(k) WHERE k>1000",
        "ANALYZE t",
      ])
        await both(a, b, sql);
      await settle(b);
      for (const sql of [
        "SELECT pg_stat_reset_single_table_counters('t'::regclass)",
        "SELECT pg_stat_reset_single_table_counters('t_pkey'::regclass)",
        "SELECT pg_stat_reset_single_table_counters('t_u'::regclass)",
        "SELECT pg_stat_reset_single_table_counters('t_partial'::regclass)",
      ])
        await both(a, b, sql);
      await settle(b);
      for (const query of [
        "SELECT * FROM t WHERE k=7",
        "SELECT * FROM t WHERE u=3",
        "SELECT * FROM t WHERE k>1000 AND k<1010",
        "SELECT * FROM t WHERE payload LIKE 'x%'",
      ]) {
        const memoryPlan = (await a.query(`EXPLAIN (FORMAT JSON) ${query}`)).rows[0]["QUERY PLAN"][0].Plan;
        const nativePlan = (await b.query(`EXPLAIN (FORMAT JSON) ${query}`)).rows[0]["QUERY PLAN"][0].Plan;
        expect(paths(memoryPlan), query).toEqual(paths(nativePlan));
        expect((await a.query(query)).rows, query).toEqual((await b.query(query)).rows);
      }
      await settle(b);
      const indexes =
        "SELECT indexrelname,idx_scan,idx_tup_read,idx_tup_fetch FROM pg_stat_user_indexes WHERE schemaname=current_schema() ORDER BY indexrelname";
      expect((await a.query(indexes)).rows).toEqual((await b.query(indexes)).rows);
      const tables =
        "SELECT seq_scan,seq_tup_read,idx_tup_fetch FROM pg_stat_user_tables WHERE schemaname=current_schema()";
      expect((await a.query(tables)).rows).toEqual((await b.query(tables)).rows);
      await both(a, b, "SELECT pg_stat_reset_single_table_counters('t_u'::regclass)");
      await settle(b);
      expect((await a.query(indexes)).rows).toEqual((await b.query(indexes)).rows);
      expect(
        (
          await a.query(
            "SELECT stats_reset IS NOT NULL AS reset FROM pg_stat_database WHERE datname=current_database()",
          )
        ).rows,
      ).toEqual([{ reset: true }]);
      for (const sql of [
        "BEGIN",
        "INSERT INTO t VALUES(2001,1,'new')",
        "UPDATE t SET u=2 WHERE k=2001",
        "DELETE FROM t WHERE k=2001",
        "ROLLBACK",
      ])
        await both(a, b, sql);
      await settle(b);
      const writes = "SELECT n_tup_ins,n_tup_upd,n_tup_del FROM pg_stat_user_tables WHERE schemaname=current_schema()";
      expect((await a.query(writes)).rows).toEqual((await b.query(writes)).rows);
      const estimates =
        "SELECT relname,reltuples,pg_relation_size(oid)::float8 AS bytes FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','i') ORDER BY relname";
      const am = (await a.query(estimates)).rows,
        bm = (await b.query(estimates)).rows;
      expect(am.map((r) => [r.relname, r.reltuples])).toEqual(bm.map((r) => [r.relname, r.reltuples]));
      am.forEach((r, i) => {
        expect(r.bytes).toBeGreaterThanOrEqual(bm[i].bytes * 0.5);
        expect(r.bytes).toBeLessThanOrEqual(bm[i].bytes * 2);
      });
    }),
  30000,
);

test(
  "#1084 native PG18 index cost ordering and EXPLAIN ANALYZE result count",
  async () =>
    pair(async (a, b) => {
      for (const sql of [
        "CREATE TABLE t(k int,u int,payload text)",
        "INSERT INTO t SELECT g,g%10,repeat('x',20) FROM generate_series(1,2000)g",
        "ANALYZE t",
      ])
        await both(a, b, sql);
      const sql = "EXPLAIN (FORMAT JSON) SELECT * FROM t WHERE u=3";
      const before = await Promise.all(
        [a, b].map(async (c) => (await c.query(sql)).rows[0]["QUERY PLAN"][0].Plan["Total Cost"]),
      );
      await both(a, b, "CREATE INDEX t_u ON t(u)");
      for (const [i, c] of [a, b].entries())
        expect((await c.query(sql)).rows[0]["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(before[i]);
      for (const c of [a, b])
        expect(
          (await c.query("EXPLAIN (ANALYZE,FORMAT JSON) SELECT * FROM t WHERE u=3")).rows[0]["QUERY PLAN"][0].Plan[
            "Actual Rows"
          ],
        ).toBe(200);
    }),
  30000,
);

test(
  "#1084 native PG18 granted and waiting relation locks",
  async () =>
    pair(async (a, b, context) => {
      await both(a, b, "CREATE TABLE held(k int)");
      const extras: pg.Client[] = [];
      try {
        const holderA = new pg.Client({ connectionString: context.memory }),
          holderB = new pg.Client({ connectionString: context.native });
        const waiterA = new pg.Client({ connectionString: context.memory }),
          waiterB = new pg.Client({ connectionString: context.native });
        extras.push(holderA, holderB, waiterA, waiterB);
        for (const c of extras) {
          await c.connect();
          await c.query(`SET search_path=${context.schema},public`);
        }
        for (const c of [holderA, holderB]) {
          await c.query("BEGIN");
          await c.query("LOCK TABLE held IN ACCESS EXCLUSIVE MODE");
        }
        const pending = [waiterA.query("SELECT * FROM held"), waiterB.query("SELECT * FROM held")];
        const locks =
          "SELECT locktype,mode,granted FROM pg_locks WHERE relation='held'::regclass ORDER BY mode,granted";
        for (let tries = 0; tries < 100; tries++) {
          if (
            (await a.query(locks)).rows.some((r) => !r.granted) &&
            (await b.query(locks)).rows.some((r) => !r.granted)
          )
            break;
          await new Promise((r) => setTimeout(r, 5));
        }
        expect((await a.query(locks)).rows).toEqual((await b.query(locks)).rows);
        expect((await a.query(locks)).rows).toContainEqual({
          locktype: "relation",
          mode: "AccessShareLock",
          granted: false,
        });
        await holderA.query("COMMIT");
        await holderB.query("COMMIT");
        await Promise.all(pending);
        expect((await a.query(locks)).rows).toEqual((await b.query(locks)).rows);
      } finally {
        await Promise.all(extras.map((c) => c.end()));
      }
    }),
  30000,
);

test(
  "#1001 native PG18 concurrent-index progress appears while blocked and clears",
  async () =>
    pair(async (a, b, context) => {
      await both(a, b, "CREATE TABLE building(k int)");
      await both(a, b, "INSERT INTO building VALUES(1)");
      const extras: pg.Client[] = [];
      try {
        const holderA = new pg.Client({ connectionString: context.memory }),
          holderB = new pg.Client({ connectionString: context.native });
        const builderA = new pg.Client({ connectionString: context.memory }),
          builderB = new pg.Client({ connectionString: context.native });
        extras.push(holderA, holderB, builderA, builderB);
        for (const c of extras) {
          await c.connect();
          await c.query(`SET search_path=${context.schema},public`);
        }
        for (const c of [holderA, holderB]) {
          await c.query("BEGIN");
          await c.query("UPDATE building SET k=2");
        }
        const pending = [
          builderA.query("CREATE INDEX CONCURRENTLY built ON building(k)").catch((e) => e),
          builderB.query("CREATE INDEX CONCURRENTLY built ON building(k)").catch((e) => e),
        ];
        const progress =
          "SELECT command,phase,relid='building'::regclass AS correct_table,index_relid<>0 AS has_index FROM pg_stat_progress_create_index WHERE relid='building'::regclass";
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const memoryRows = (await a.query(progress)).rows;
          const nativeRows = (await b.query(progress)).rows;
          if (
            memoryRows[0]?.phase === "waiting for writers before build" &&
            nativeRows[0]?.phase === "waiting for writers before build"
          )
            break;
          await new Promise((r) => setTimeout(r, 5));
        }
        expect((await a.query(progress)).rows).toEqual((await b.query(progress)).rows);
        expect((await a.query(progress)).rows.length).toBe(1);
        await holderA.query("COMMIT");
        await holderB.query("COMMIT");
        await Promise.all(pending);
        expect((await a.query(progress)).rows).toEqual([]);
        expect((await b.query(progress)).rows).toEqual([]);
      } finally {
        await Promise.all(extras.map((c) => c.end()));
      }
    }),
  30000,
);
