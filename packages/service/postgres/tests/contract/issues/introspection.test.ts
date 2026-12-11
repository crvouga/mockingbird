import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { errorParity, parity, sequenceParity } from "../helpers.ts";

parity(
  "#998 sequence relation reads an uncalled sequence",
  ["CREATE SEQUENCE probe_seq START 9"],
  "SELECT last_value, is_called FROM probe_seq",
);
sequenceParity(
  "#998 sequence aliases, setval and nextval state",
  ["CREATE SEQUENCE probe_seq"],
  [
    { sql: "SELECT nextval('probe_seq')", query: true },
    { sql: "SELECT s.last_value, s.is_called FROM probe_seq AS s", query: true },
    { sql: "SELECT setval('probe_seq',41,false)", query: true },
    { sql: "SELECT * FROM probe_seq", query: true },
  ],
);
parity(
  "#1001 progress index view exists and is empty",
  [],
  "SELECT pid, datname, relid, index_relid, command, phase FROM pg_stat_progress_create_index",
);
parity(
  "#1004 ANALYZE column null and distinct statistics",
  [
    "CREATE TABLE stat_probe(k int, u int, payload text)",
    "INSERT INTO stat_probe SELECT g, g % 10, CASE WHEN g % 4 = 0 THEN NULL ELSE 'sample' END FROM generate_series(1,2000) g",
    "ANALYZE stat_probe",
  ],
  "SELECT attname, null_frac, n_distinct, avg_width FROM pg_stats WHERE tablename='stat_probe' ORDER BY attname",
);
parity(
  "#1000 single-relation reset updates database timestamp",
  ["CREATE TABLE reset_probe(k int)", "SELECT pg_stat_reset_single_table_counters('reset_probe'::regclass)"],
  "SELECT stats_reset IS NOT NULL AS reset FROM pg_stat_database WHERE datname=current_database()",
);
errorParity("#1000 unknown shared reset target", [], "SELECT pg_stat_reset_shared('unknown')");

const workload = [
  "CREATE TABLE t(k int, u int, payload text)",
  "INSERT INTO t SELECT g,g%10,repeat('x',20) FROM generate_series(1,2000)g",
  "ANALYZE t",
];
function database(): Database {
  const d = new Database();
  for (const sql of workload) d.exec(sql);
  return d;
}
function plan(d: Database, query: string, options = "FORMAT JSON"): Record<string, any> {
  return JSON.parse(d.query(`EXPLAIN (${options}) ${query}`)[0]!["QUERY PLAN"] as string)[0].Plan;
}
test("#1002 real access path, lower cost, document formats and measured rows", () => {
  const d = database();
  try {
    const before = plan(d, "SELECT * FROM t WHERE u=3");
    expect(before["Node Type"]).toBe("Seq Scan");
    d.exec("CREATE INDEX t_u ON t(u)");
    const after = plan(d, "SELECT * FROM t WHERE u=3");
    expect(after["Node Type"]).toBe("Bitmap Heap Scan");
    expect(after.Plans[0]["Index Name"]).toBe("t_u");
    expect(after["Total Cost"]).toBeLessThan(before["Total Cost"]);
    expect(plan(d, "SELECT * FROM t WHERE u=3", "ANALYZE, FORMAT JSON")["Actual Rows"]).toBe(200);
    expect(d.query("EXPLAIN (FORMAT XML) SELECT * FROM t WHERE k=3")[0]!["QUERY PLAN"]).toContain(
      "<Node-Type>Seq Scan</Node-Type>",
    );
    expect(
      JSON.parse(d.query("EXPLAIN (FORMAT YAML) SELECT * FROM t WHERE k=3")[0]!["QUERY PLAN"] as string)[0].Plan[
        "Node Type"
      ],
    ).toBe("Seq Scan");
    expect(d.query("SELECT idx_scan,idx_tup_read FROM pg_stat_user_indexes")).toEqual([
      { idx_scan: 1n, idx_tup_read: 200n },
    ]);
  } finally {
    d.close();
  }
});
test("#999 partial, range and IN scans read actual secondary index candidates", () => {
  const d = database();
  try {
    d.exec("CREATE INDEX t_partial ON t(k) WHERE k>1000");
    expect(d.query("SELECT count(*) AS n FROM t WHERE k>1000 AND k<1010")).toEqual([{ n: 9n }]);
    expect(d.query("SELECT count(*) AS n FROM t WHERE k IN (1001,1002,1002)")).toEqual([{ n: 2n }]);
    expect(d.query("SELECT idx_scan,idx_tup_read FROM pg_stat_user_indexes")).toEqual([
      { idx_scan: 2n, idx_tup_read: 11n },
    ]);
    d.exec("SELECT * FROM t WHERE payload LIKE 'x%'");
    expect(d.query("SELECT seq_scan,seq_tup_read FROM pg_stat_user_tables")).toEqual([
      { seq_scan: 1n, seq_tup_read: 2000n },
    ]);
    d.exec("SELECT pg_stat_reset_single_table_counters('t_partial'::regclass)");
    expect(d.query("SELECT idx_scan,idx_tup_read FROM pg_stat_user_indexes")).toEqual([
      { idx_scan: 0n, idx_tup_read: 0n },
    ]);
    d.exec("SELECT pg_stat_reset()");
    expect(d.query("SELECT seq_scan,n_tup_ins FROM pg_stat_user_tables")).toEqual([{ seq_scan: 0n, n_tup_ins: 0n }]);
  } finally {
    d.close();
  }
});
test("#1003 hypothetical indexes influence only plain EXPLAIN and reset cleanly", () => {
  const d = database();
  try {
    d.exec("CREATE EXTENSION hypopg");
    const before = plan(d, "SELECT * FROM t WHERE k=3");
    const created = d.query("SELECT * FROM hypopg_create_index('CREATE INDEX ON t(k)')")[0]!;
    const after = plan(d, "SELECT * FROM t WHERE k=3");
    expect(after["Index Name"]).toBe(created.indexname);
    expect(after["Total Cost"]).toBeLessThan(before["Total Cost"]);
    expect(d.query("SELECT count(*) AS n FROM hypopg_list_indexes")).toEqual([{ n: 1n }]);
    expect(plan(d, "SELECT * FROM t WHERE k=3", "ANALYZE, FORMAT JSON")["Node Type"]).toBe("Seq Scan");
    expect(d.query("SELECT count(*) AS n FROM pg_indexes WHERE tablename='t'")).toEqual([{ n: 0n }]);
    d.exec("SELECT hypopg_reset()");
    expect(plan(d, "SELECT * FROM t WHERE k=3")["Node Type"]).toBe("Seq Scan");
  } finally {
    d.close();
  }
});
test("#1002 unsupported buffer accounting fails before executing volatile targets", () => {
  const d = new Database();
  try {
    d.exec("CREATE SEQUENCE untouched");
    expect(() => d.query("EXPLAIN (ANALYZE,BUFFERS) SELECT nextval('untouched')")).toThrow();
    expect(d.query("SELECT is_called FROM untouched")).toEqual([{ is_called: false }]);
  } finally {
    d.close();
  }
});

parity(
  "#1004 pg_stats array-valued MCV fields are readable",
  [
    "CREATE TABLE mcv_probe(k int)",
    "INSERT INTO mcv_probe SELECT g % 10 FROM generate_series(1,2000)g",
    "ANALYZE mcv_probe",
  ],
  "SELECT most_common_vals,most_common_freqs,histogram_bounds,correlation FROM pg_stats WHERE tablename='mcv_probe'",
);
