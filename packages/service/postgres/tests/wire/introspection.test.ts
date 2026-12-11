import { expect, test } from "bun:test";
import pg from "pg";
import { serve } from "../../src/wire/index.ts";

test("#1003 hypothetical indexes are local to a connection, survive rollback and never execute", async () => {
  const server = await serve({ port: 0 });
  const a = new pg.Client({ connectionString: server.connectionString }),
    b = new pg.Client({ connectionString: server.connectionString });
  await a.connect();
  await b.connect();
  try {
    await a.query("CREATE TABLE t(k int, payload text)");
    await a.query("INSERT INTO t SELECT g,repeat('x',20) FROM generate_series(1,2000)g");
    await a.query("ANALYZE t");
    await a.query("CREATE EXTENSION hypopg");
    await a.query("BEGIN");
    const created = (await a.query("SELECT * FROM hypopg_create_index('CREATE INDEX ON t(k)')")).rows[0];
    await a.query("ROLLBACK");
    const explain = "EXPLAIN (FORMAT JSON) SELECT * FROM t WHERE k=3";
    expect((await a.query(explain)).rows[0]["QUERY PLAN"][0].Plan["Index Name"]).toBe(created.indexname);
    expect((await b.query(explain)).rows[0]["QUERY PLAN"][0].Plan["Node Type"]).toBe("Seq Scan");
    expect((await b.query("SELECT * FROM hypopg_list_indexes")).rows).toEqual([]);
    expect(
      (await a.query("EXPLAIN (ANALYZE,FORMAT JSON) SELECT * FROM t WHERE k=3")).rows[0]["QUERY PLAN"][0].Plan[
        "Node Type"
      ],
    ).toBe("Seq Scan");
    expect((await a.query("SELECT hypopg_relation_size($1::oid)>0 AS sized", [created.indexrelid])).rows).toEqual([
      { sized: true },
    ]);
    expect((await a.query("SELECT hypopg_drop_index($1::oid) AS dropped", [created.indexrelid])).rows).toEqual([
      { dropped: true },
    ]);
    expect((await a.query(explain)).rows[0]["QUERY PLAN"][0].Plan["Node Type"]).toBe("Seq Scan");
  } finally {
    await a.end();
    await b.end();
    await server.close();
  }
});

test("#999 counters and reset timestamps are shared across connections", async () => {
  const server = await serve({ port: 0 }),
    a = new pg.Client({ connectionString: server.connectionString }),
    b = new pg.Client({ connectionString: server.connectionString });
  await a.connect();
  await b.connect();
  try {
    await a.query("CREATE TABLE t(k int PRIMARY KEY)");
    await a.query("INSERT INTO t SELECT g FROM generate_series(1,2000)g");
    await a.query("ANALYZE t");
    await a.query("SELECT * FROM t WHERE k=42");
    expect((await b.query("SELECT idx_scan,idx_tup_read FROM pg_stat_user_indexes")).rows).toEqual([
      { idx_scan: "1", idx_tup_read: "1" },
    ]);
    await b.query("SELECT pg_stat_reset()");
    expect((await a.query("SELECT idx_scan,idx_tup_read FROM pg_stat_user_indexes")).rows).toEqual([
      { idx_scan: "0", idx_tup_read: "0" },
    ]);
    expect(
      (await a.query("SELECT stats_reset IS NOT NULL AS reset FROM pg_stat_database WHERE datname=current_database()"))
        .rows,
    ).toEqual([{ reset: true }]);
  } finally {
    await a.end();
    await b.end();
    await server.close();
  }
});
