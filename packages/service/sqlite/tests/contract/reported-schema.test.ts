import { Database as Oracle } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Database } from "../../src/index.ts";
import { runInternal } from "../fuzz/fast-path-helpers.ts";

function differential(name: string, statements: string[]): void {
  for (const forceFullInsert of [false, true]) {
    test(`${name} (${forceFullInsert ? "full" : "fast"} inserts)`, () => {
      const memory = new Database();
      const oracle = new Oracle(":memory:");
      try {
        for (const sql of statements) {
          let expected: unknown;
          let actual: unknown;
          try {
            expected = { rows: oracle.prepare(sql).all() };
          } catch (error) {
            expected = { error: (error as Error).message };
          }
          try {
            if (forceFullInsert && /^\s*(INSERT|REPLACE)/i.test(sql)) {
              const result = runInternal(memory, sql, { forceFullInsert });
              actual = { rows: result.rows };
            } else actual = { rows: memory.prepare(sql).all() };
          } catch (error) {
            actual = { error: (error as Error).message };
          }
          expect(actual, sql).toEqual(expected);
        }
      } finally {
        memory.close();
        oracle.close();
      }
    });
  }
}

differential("#1035 unqualified upsert target and excluded", [
  "CREATE TABLE counters(name TEXT PRIMARY KEY, hits INTEGER NOT NULL)",
  "INSERT INTO counters VALUES ('home',1)",
  "INSERT INTO counters VALUES ('home',2) ON CONFLICT(name) DO UPDATE SET hits=hits+excluded.hits RETURNING hits",
  "SELECT * FROM counters",
]);
differential("#1041 ALTER rewrites table/index/view/trigger SQL", [
  "CREATE TABLE a(id INTEGER PRIMARY KEY, name TEXT)",
  "CREATE INDEX a_name ON a(name)",
  "CREATE VIEW v AS SELECT id, name FROM a",
  "CREATE TRIGGER tr AFTER UPDATE OF name ON a BEGIN SELECT new.name; END",
  "INSERT INTO a VALUES(1,'x')",
  "ALTER TABLE a RENAME COLUMN name TO title",
  "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name",
  "SELECT * FROM v",
  "ALTER TABLE a RENAME TO b",
  "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name",
  "SELECT * FROM v",
  "ALTER TABLE b ADD COLUMN extra INT DEFAULT 7",
  "SELECT sql FROM sqlite_master WHERE name='b'",
  "ALTER TABLE b DROP COLUMN extra",
  "SELECT sql FROM sqlite_master WHERE name='b'",
  "SELECT * FROM v",
]);
differential("#1042 exact constraint errors", [
  "CREATE TABLE t(email TEXT UNIQUE, b INT, c INT, n INT CHECK (n > 0), UNIQUE(b,c))",
  "INSERT INTO t VALUES('a',1,1,1)",
  "INSERT INTO t VALUES('a',2,2,1)",
  "INSERT INTO t VALUES('b',1,1,1)",
  "INSERT INTO t VALUES('b',2,2,0)",
  "CREATE TABLE p(id INTEGER PRIMARY KEY)",
  "INSERT INTO p VALUES(1)",
  "INSERT INTO p VALUES(1)",
  "CREATE TABLE s(id TEXT PRIMARY KEY) STRICT",
  "INSERT INTO s VALUES(NULL)",
  "CREATE TABLE ordinary(id TEXT PRIMARY KEY)",
  "INSERT INTO ordinary VALUES(NULL),(NULL)",
]);
differential("#1043 defaults preserve SQL text", [
  "CREATE TABLE t(a DEFAULT CURRENT_TIMESTAMP,b DEFAULT (lower('X')),c DEFAULT -1,d DEFAULT 1.5,e DEFAULT 'a''b',f DEFAULT NULL)",
  "PRAGMA table_info(t)",
  "SELECT name,dflt_value,typeof(dflt_value) AS kind FROM pragma_table_info('t')",
]);
differential("#1044 strict PK metadata and index origins", [
  "CREATE TABLE s(id TEXT PRIMARY KEY, v TEXT UNIQUE) STRICT",
  "PRAGMA table_info(s)",
  "PRAGMA index_list(s)",
  "CREATE TABLE w(a,b,PRIMARY KEY(b,a)) WITHOUT ROWID",
  "PRAGMA table_info(w)",
  "PRAGMA index_list(w)",
]);
differential("#1048 row assignments evaluate tuple and subquery once", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY,a,b)",
  "INSERT INTO t VALUES(1,1,2)",
  "UPDATE t SET (a,b)=(b,a)",
  "SELECT * FROM t",
  "UPDATE t SET (a,b)=(SELECT a+10,b+20)",
  "SELECT * FROM t",
  "UPDATE t SET (a,b)=(SELECT 3,4 WHERE 0)",
  "SELECT * FROM t",
  "UPDATE t SET (a,b)=(SELECT 1)",
]);
differential("#1049 multiple upsert clauses and SELECT source", [
  "CREATE TABLE u(id INTEGER PRIMARY KEY,k TEXT UNIQUE,n INT DEFAULT 0)",
  "INSERT INTO u(id,k) VALUES(1,'a')",
  "INSERT INTO u(id,k) VALUES(2,'a') ON CONFLICT(id) DO UPDATE SET n=1 ON CONFLICT(k) DO UPDATE SET n=2",
  "INSERT INTO u(k) SELECT 'a' ON CONFLICT(k) DO UPDATE SET n=n+10",
  "SELECT * FROM u",
  "INSERT INTO u VALUES(1,'b',0) ON CONFLICT(k) DO NOTHING ON CONFLICT DO UPDATE SET n=n+1",
  "SELECT * FROM u",
]);
differential("#1051 schema-qualified pragmas", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY)",
  "PRAGMA main.table_info(t)",
  "PRAGMA main.index_list(t)",
  "PRAGMA main.user_version=5",
  "PRAGMA main.user_version",
  "ATTACH ':memory:' AS aux",
  "CREATE TABLE aux.t(x TEXT)",
  "PRAGMA aux.table_info(t)",
  "PRAGMA aux.user_version=7",
  "PRAGMA aux.user_version",
  "PRAGMA main.user_version",
]);
differential("#1054 recursive trigger is disabled by default", [
  "CREATE TABLE cnt(n INT)",
  "INSERT INTO cnt VALUES(0)",
  "CREATE TRIGGER bump AFTER UPDATE ON cnt WHEN new.n<5 BEGIN UPDATE cnt SET n=n+1; END",
  "UPDATE cnt SET n=1",
  "SELECT n FROM cnt",
  "PRAGMA recursive_triggers=ON",
  "UPDATE cnt SET n=1",
  "SELECT n FROM cnt",
]);
differential("#1064 sqlite_sequence supports read/update/delete/rollback", [
  "CREATE TABLE ai(id INTEGER PRIMARY KEY AUTOINCREMENT,v TEXT)",
  "SELECT name,seq FROM sqlite_sequence",
  "INSERT INTO ai(v) VALUES('a'),('b')",
  "SELECT name,seq FROM sqlite_sequence",
  "SELECT name FROM sqlite_master WHERE name='sqlite_sequence'",
  "UPDATE sqlite_sequence SET seq=100 WHERE name='ai'",
  "INSERT INTO ai(v) VALUES('c') RETURNING id",
  "BEGIN",
  "INSERT INTO ai(v) VALUES('d')",
  "ROLLBACK",
  "SELECT name,seq FROM sqlite_sequence",
  "DELETE FROM ai",
  "DELETE FROM sqlite_sequence WHERE name='ai'",
  "INSERT INTO ai(v) VALUES('e') RETURNING id",
  "ALTER TABLE ai RENAME TO renamed",
  "SELECT name,seq FROM sqlite_sequence",
  "DROP TABLE renamed",
  "SELECT name,seq FROM sqlite_sequence",
]);
differential("#1065 TEMP catalogs", [
  "CREATE TABLE m(x)",
  "CREATE TEMP TABLE tmp(x)",
  "CREATE INDEX ti ON tmp(x)",
  "CREATE TEMP VIEW tv AS SELECT x FROM tmp",
  "SELECT name FROM sqlite_master ORDER BY name",
  "SELECT name FROM temp.sqlite_master ORDER BY name",
  "SELECT name FROM sqlite_temp_master ORDER BY name",
]);
differential("#1066 reject unmatched conflict targets before inserting", [
  "CREATE TABLE u(id INTEGER PRIMARY KEY,k TEXT UNIQUE,note TEXT,c INT)",
  "CREATE UNIQUE INDEX u_c ON u(c) WHERE c>0",
  "INSERT INTO u(k) VALUES('q') ON CONFLICT(note) DO NOTHING",
  "INSERT INTO u(k,c) VALUES('r',1) ON CONFLICT(c) DO NOTHING",
  "INSERT INTO u(k,c) VALUES('s',2) ON CONFLICT(c) WHERE c>0 DO NOTHING",
  "SELECT * FROM u",
]);
differential("#1067 reject forbidden index expressions atomically", [
  "CREATE TABLE t(a,b)",
  "CREATE INDEX i1 ON t(a) WHERE random()>0",
  "CREATE INDEX i2 ON t(random())",
  "CREATE INDEX i3 ON t(a) WHERE (SELECT 1)",
  "SELECT name FROM sqlite_master WHERE type='index'",
]);
differential("#1068 DROP TABLE honors foreign keys and cascade", [
  "PRAGMA foreign_keys=ON",
  "CREATE TABLE p(id INTEGER PRIMARY KEY)",
  "CREATE TABLE c(pid INT REFERENCES p(id))",
  "INSERT INTO p VALUES(1)",
  "INSERT INTO c VALUES(1)",
  "DROP TABLE p",
  "SELECT name FROM sqlite_master ORDER BY name",
  "DROP TABLE c",
  "CREATE TABLE c(pid INT REFERENCES p(id) ON DELETE CASCADE)",
  "INSERT INTO c VALUES(1)",
  "DROP TABLE p",
  "SELECT * FROM c",
]);
differential("#1069 reject invalid schema definitions", [
  "CREATE TABLE w(id INTEGER PRIMARY KEY AUTOINCREMENT,v) WITHOUT ROWID",
  "CREATE TABLE t(a)",
  "ALTER TABLE t ADD COLUMN u TEXT UNIQUE",
  "ALTER TABLE t ADD COLUMN p INTEGER PRIMARY KEY",
  "CREATE TABLE sqlite_x(a)",
]);
differential("#1072 ANALYZE prefix estimates and missing tables", [
  "CREATE TABLE t(a,b)",
  "CREATE INDEX t_ab ON t(a,b)",
  "INSERT INTO t VALUES(1,1),(1,2),(2,3)",
  "CREATE TABLE e(x)",
  "ANALYZE",
  "SELECT tbl,idx,stat FROM sqlite_stat1 ORDER BY tbl,idx",
  "ANALYZE nope",
]);
differential("#1073 view table metadata", [
  "CREATE TABLE t(a INT,b TEXT)",
  "CREATE VIEW v(x,y) AS SELECT a,b FROM t",
  "CREATE VIEW v2 AS SELECT a+1 AS s,b FROM t",
  "PRAGMA table_info(v)",
  "SELECT name,type FROM pragma_table_info('v2')",
  "PRAGMA table_xinfo(v)",
]);
differential("#1079 pragma setters retain values", [
  "PRAGMA temp_store=MEMORY",
  "PRAGMA temp_store",
  "PRAGMA busy_timeout=5000",
  "PRAGMA busy_timeout",
  "PRAGMA temp_store=FILE",
  "PRAGMA temp_store",
  "PRAGMA busy_timeout=-1",
  "PRAGMA busy_timeout",
]);
differential("#1074 RETURNING names and #1075 execution errors", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY,v)",
  "CREATE TABLE t(v)",
  "CREATE INDEX ix ON t(v)",
  "CREATE INDEX ix ON t(v)",
  "INSERT INTO t(missing) VALUES(1)",
  "INSERT INTO t VALUES(1,3) RETURNING rowid,v + 1",
]);

differential("#1064 ignored inserts consume sequence values and aborted statements restore them", [
  "CREATE TABLE ai(id INTEGER PRIMARY KEY AUTOINCREMENT,v TEXT UNIQUE)",
  "INSERT INTO ai(v) VALUES('a')",
  "INSERT OR IGNORE INTO ai(v) VALUES('a')",
  "SELECT name,seq FROM sqlite_sequence",
  "INSERT INTO ai(v) VALUES('b') RETURNING id",
  "INSERT INTO ai(v) VALUES('c'),('a')",
  "SELECT name,seq FROM sqlite_sequence",
  "SELECT * FROM ai ORDER BY id",
  "UPDATE sqlite_sequence SET seq=0",
  "INSERT INTO ai(v) VALUES('d') RETURNING id",
]);
differential("#1049 upsert ABORT restores earlier rows and selects only the first matching clause", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY,k TEXT UNIQUE,n INT CHECK(n>0))",
  "INSERT INTO t VALUES(1,'a',1),(2,'b',2)",
  "INSERT INTO t VALUES(1,'a',3),(2,'b',0) ON CONFLICT(id) DO UPDATE SET n=excluded.n",
  "SELECT * FROM t ORDER BY id",
  "INSERT INTO t VALUES(1,'b',9) ON CONFLICT(id) DO UPDATE SET n=10 ON CONFLICT(k) DO UPDATE SET n=20",
  "SELECT * FROM t ORDER BY id",
]);
differential("#1051 schema-specific pragma catalogs do not leak temp tables", [
  "CREATE TABLE m(a)",
  "CREATE TEMP TABLE tmp(b)",
  "CREATE INDEX ix ON tmp(b)",
  "PRAGMA main.table_info(tmp)",
  "PRAGMA temp.table_info(m)",
  "PRAGMA temp.table_info(tmp)",
  "PRAGMA main.index_list(tmp)",
  "PRAGMA temp.index_list(tmp)",
  "PRAGMA main.index_info(ix)",
  "PRAGMA temp.index_info(ix)",
]);
differential("#1041 rename preserves unrelated aliases and string literals", [
  "CREATE TABLE a(id INTEGER PRIMARY KEY, name TEXT DEFAULT 'name')",
  "INSERT INTO a VALUES(1,'x')",
  "CREATE VIEW v AS SELECT name AS name, 'name' AS literal FROM a",
  "ALTER TABLE a RENAME COLUMN name TO title",
  "SELECT name,sql FROM sqlite_master ORDER BY name",
  "SELECT * FROM v",
]);
differential("#1041 rename respects qualified references and remains atomic on name collisions", [
  "CREATE TABLE a(id INTEGER PRIMARY KEY,name TEXT UNIQUE)",
  "CREATE TABLE b(name TEXT)",
  "CREATE VIEW v AS SELECT a.name AS name,b.name AS other FROM a,b",
  "ALTER TABLE a RENAME COLUMN name TO title",
  "SELECT name,sql FROM sqlite_master ORDER BY name",
  "ALTER TABLE a RENAME TO b",
  "SELECT name,sql FROM sqlite_master ORDER BY name",
  "ALTER TABLE a RENAME TO c",
  "SELECT name,sql FROM sqlite_master ORDER BY name",
]);
differential("#1041 foreign-key references change without renaming child columns", [
  "PRAGMA foreign_keys=ON",
  "CREATE TABLE p(id INTEGER PRIMARY KEY)",
  "CREATE TABLE c(id INT REFERENCES p(id))",
  "ALTER TABLE p RENAME COLUMN id TO key",
  "SELECT name,sql FROM sqlite_master ORDER BY name",
  "INSERT INTO p VALUES(1)",
  "INSERT INTO c(id) VALUES(1)",
  "SELECT * FROM c",
]);
differential("#1068 multi-row implicit delete rolls back cascades if a constraint fails", [
  "PRAGMA foreign_keys=ON",
  "CREATE TABLE p(id INTEGER PRIMARY KEY)",
  "CREATE TABLE cascade_child(pid INT REFERENCES p(id) ON DELETE CASCADE)",
  "CREATE TABLE restrict_child(pid INT REFERENCES p(id))",
  "INSERT INTO p VALUES(1),(2)",
  "INSERT INTO cascade_child VALUES(1),(2)",
  "INSERT INTO restrict_child VALUES(2)",
  "DROP TABLE p",
  "SELECT * FROM p ORDER BY id",
  "SELECT * FROM cascade_child ORDER BY pid",
  "DROP TABLE restrict_child",
  "DROP TABLE p",
  "SELECT * FROM cascade_child",
]);
differential("DDL and ANALYZE preserve changes() from the last DML", [
  "CREATE TABLE t(a)",
  "INSERT INTO t VALUES(1),(2)",
  "CREATE TABLE second(b)",
  "SELECT changes() AS n",
  "CREATE INDEX ix ON t(a)",
  "SELECT changes() AS n",
  "ANALYZE",
  "SELECT changes() AS n",
  "DROP TABLE second",
  "SELECT changes() AS n",
  "REINDEX",
  "SELECT changes() AS n",
  "VACUUM",
  "SELECT changes() AS n",
]);
