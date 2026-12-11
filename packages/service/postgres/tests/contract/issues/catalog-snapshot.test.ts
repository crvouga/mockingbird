import { expect, test } from "bun:test";
import { Database, Snapshot } from "../../../src/index.ts";

test("snapshot preserves new relation, collation, extension and ANALYZE metadata", () => {
  const db = new Database();
  db.exec("CREATE COLLATION ci (provider=icu,locale='und-u-ks-level2',deterministic=false)");
  db.exec("CREATE EXTENSION btree_gist");
  db.exec("CREATE TABLE t (v text COLLATE ci UNIQUE) WITH (fillfactor=70)");
  db.exec("INSERT INTO t VALUES ('A')");
  db.exec("CREATE VIEW v AS SELECT v FROM t");
  db.exec("ANALYZE t");
  const restored = Snapshot.decode(db.snapshot().encode()).open();
  for (const sql of [
    "SELECT reloptions FROM pg_class WHERE relname='t'",
    "SELECT attname,null_frac,n_distinct FROM pg_stats WHERE tablename='t' ORDER BY attname",
    "SELECT extname FROM pg_extension WHERE extname='btree_gist'",
    "SELECT 'A'='a' COLLATE ci AS same",
  ])
    expect(restored.query(sql)).toEqual(db.query(sql));
  expect(() => restored.exec("DROP TABLE t")).toThrow();
  expect(() => restored.exec("INSERT INTO t VALUES ('a')")).toThrow();
  db.close();
  restored.close();
});
