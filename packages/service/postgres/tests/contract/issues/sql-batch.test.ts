import { expect } from "bun:test";
import { matrixBoth } from "../../harness/matrix.ts";
import { expectParity } from "../../harness/assert.ts";
import { errorParity, parity, sequenceParity, setupBoth } from "../helpers.ts";

errorParity(
  "#990 DROP TABLE restrict protects dependent view",
  ["CREATE TABLE dv(id int)", "CREATE VIEW dvv AS SELECT * FROM dv"],
  "DROP TABLE dv",
);
sequenceParity(
  "#990 cascading drop removes transitive views",
  ["CREATE TABLE dv(id int)", "CREATE VIEW dvv AS SELECT * FROM dv", "CREATE VIEW dvv2 AS SELECT * FROM dvv"],
  [
    { sql: "DROP TABLE dv CASCADE" },
    { sql: "SELECT relname FROM pg_class WHERE relname IN ('dv','dvv','dvv2') ORDER BY relname", query: true },
  ],
);
errorParity(
  "#990 DROP VIEW restrict protects dependent view",
  ["CREATE VIEW first AS SELECT 1 AS id", "CREATE VIEW second AS SELECT * FROM first"],
  "DROP VIEW first",
);
errorParity(
  "#993 prepared result descriptor survives DDL",
  ["CREATE TABLE ps(id int, v int)", "PREPARE p AS SELECT * FROM ps", "ALTER TABLE ps ALTER COLUMN v TYPE text"],
  "EXECUTE p",
);
errorParity(
  "#993 prepared star rejects added column before first execution",
  ["CREATE TABLE ps(id int)", "PREPARE p AS SELECT * FROM ps", "ALTER TABLE ps ADD COLUMN v text"],
  "EXECUTE p",
);
parity(
  "#993 unchanged prepared projection survives unrelated DDL",
  [
    "CREATE TABLE ps(id int)",
    "INSERT INTO ps VALUES (7)",
    "PREPARE p AS SELECT id FROM ps",
    "ALTER TABLE ps ADD COLUMN v text",
  ],
  "EXECUTE p",
);
sequenceParity(
  "#995 deferrable unique permits a statement-wide swap",
  ["CREATE TABLE du(id int, pos int UNIQUE DEFERRABLE INITIALLY DEFERRED)", "INSERT INTO du VALUES (1,1),(2,2)"],
  [{ sql: "UPDATE du SET pos=3-pos" }, { sql: "SELECT * FROM du ORDER BY id", query: true }],
);
sequenceParity(
  "#995 deferred duplicate can be repaired before COMMIT",
  [
    "CREATE TABLE du(id int, pos int CONSTRAINT du_key UNIQUE DEFERRABLE INITIALLY DEFERRED)",
    "INSERT INTO du VALUES (1,1),(2,2)",
  ],
  [
    { sql: "BEGIN" },
    { sql: "UPDATE du SET pos=1 WHERE id=2" },
    { sql: "UPDATE du SET pos=2 WHERE id=1" },
    { sql: "SET CONSTRAINTS du_key IMMEDIATE" },
    { sql: "COMMIT" },
    { sql: "SELECT * FROM du ORDER BY id", query: true },
  ],
);
errorParity(
  "#995 immediate deferrable unique rejects final duplicate",
  ["CREATE TABLE du(pos int UNIQUE DEFERRABLE)", "INSERT INTO du VALUES(1),(2)"],
  "UPDATE du SET pos=1",
);
errorParity(
  "#996 exclusion constraint rejects overlapping ranges",
  ["CREATE TABLE ex(r int4range, EXCLUDE USING gist(r WITH &&))", "INSERT INTO ex VALUES ('[1,5)')"],
  "INSERT INTO ex VALUES ('[3,8)')",
);
sequenceParity(
  "#996 named exclusion ON CONFLICT DO NOTHING",
  [
    "CREATE TABLE ex(r int4range, CONSTRAINT no_overlap EXCLUDE USING gist(r WITH &&))",
    "INSERT INTO ex VALUES ('[1,5)')",
  ],
  [
    { sql: "INSERT INTO ex VALUES ('[3,8)'),('[5,9)') ON CONFLICT ON CONSTRAINT no_overlap DO NOTHING" },
    { sql: "SELECT r::text FROM ex ORDER BY r", query: true },
  ],
);
errorParity("#997 prepared transactions disabled uses 55000", ["BEGIN"], "PREPARE TRANSACTION 'batch_x'");
sequenceParity(
  "#1080 table storage settings round trip",
  ["CREATE TABLE opts(id int) WITH (fillfactor=80)"],
  [
    { sql: "SELECT reloptions FROM pg_class WHERE relname='opts'", query: true },
    { sql: "ALTER TABLE opts SET(fillfactor=70,autovacuum_enabled=false)" },
    { sql: "SELECT reloptions FROM pg_class WHERE relname='opts'", query: true },
    { sql: "ALTER TABLE opts RESET(fillfactor)" },
    { sql: "SELECT reloptions FROM pg_class WHERE relname='opts'", query: true },
    { sql: "ALTER TABLE opts RESET(autovacuum_enabled)" },
    { sql: "SELECT reloptions FROM pg_class WHERE relname='opts'", query: true },
  ],
);
errorParity("#1080 invalid table storage parameter is rejected", [], "CREATE TABLE opts(id int) WITH(fillfactor=101)");

matrixBoth("#1083 failed multi-row DML rolls back every row", async (memory, postgres) => {
  await setupBoth(memory, postgres, [
    "CREATE TABLE atomic(id int PRIMARY KEY, v int CHECK(v>0))",
    "INSERT INTO atomic VALUES(1,1),(2,2)",
  ]);
  for (const sql of ["INSERT INTO atomic VALUES (3,3),(4,-1)", "UPDATE atomic SET v=2-id"]) {
    const a = await memory.exec(sql),
      b = await postgres.exec(sql);
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
    expect(a.error?.sqlstate).toBe(b.error?.sqlstate);
    expectParity(
      await memory.query("SELECT * FROM atomic ORDER BY id"),
      await postgres.query("SELECT * FROM atomic ORDER BY id"),
    );
  }
});
sequenceParity(
  "#1083 repeated rollback to the same savepoint",
  ["CREATE TABLE sp(id int)"],
  [
    { sql: "BEGIN" },
    { sql: "SAVEPOINT s" },
    { sql: "INSERT INTO sp VALUES(1)" },
    { sql: "ROLLBACK TO s" },
    { sql: "INSERT INTO sp VALUES(2)" },
    { sql: "ROLLBACK TO s" },
    { sql: "COMMIT" },
    { sql: "SELECT * FROM sp", query: true },
  ],
);

sequenceParity(
  "#995 commit rejects deferred duplicate and rolls back",
  ["CREATE TABLE du(id int, pos int UNIQUE DEFERRABLE INITIALLY DEFERRED)", "INSERT INTO du VALUES(1,1),(2,2)"],
  [
    { sql: "BEGIN" },
    { sql: "UPDATE du SET pos=1 WHERE id=2" },
    { sql: "COMMIT" },
    { sql: "SELECT * FROM du ORDER BY id", query: true },
  ],
);
sequenceParity(
  "#995 initially immediate deferrable unique permits swaps",
  ["CREATE TABLE du(pos int UNIQUE DEFERRABLE)", "INSERT INTO du VALUES(1),(2)"],
  [{ sql: "UPDATE du SET pos=3-pos" }, { sql: "SELECT pos FROM du ORDER BY pos", query: true }],
);
errorParity(
  "#995 SET CONSTRAINTS checks outstanding duplicates",
  [
    "CREATE TABLE du(pos int CONSTRAINT du_key UNIQUE DEFERRABLE INITIALLY DEFERRED)",
    "BEGIN",
    "INSERT INTO du VALUES(1),(1)",
  ],
  "SET CONSTRAINTS du_key IMMEDIATE",
);
errorParity(
  "#995 ADD CONSTRAINT validates deferrable key immediately",
  ["CREATE TABLE du(pos int)", "INSERT INTO du VALUES(1),(1)"],
  "ALTER TABLE du ADD CONSTRAINT du_key UNIQUE(pos) DEFERRABLE INITIALLY DEFERRED",
);
parity(
  "#996 btree_gist permits overlaps in separate rooms",
  [
    "CREATE EXTENSION btree_gist",
    "CREATE TABLE booking(room int, during int4range, CONSTRAINT room_overlap EXCLUDE USING gist(room WITH =, during WITH &&))",
    "INSERT INTO booking VALUES(1,'[1,5)'),(2,'[3,8)'),(1,'[5,9)')",
  ],
  "SELECT room,during::text FROM booking ORDER BY room,during",
);
errorParity(
  "#996 btree_gist rejects overlap in same room",
  [
    "CREATE EXTENSION btree_gist",
    "CREATE TABLE booking(room int, during int4range, EXCLUDE USING gist(room WITH =, during WITH &&))",
    "INSERT INTO booking VALUES(1,'[1,5)')",
  ],
  "INSERT INTO booking VALUES(1,'[3,8)')",
);
sequenceParity(
  "#996 exclusion UPDATE failure restores original rows",
  [
    "CREATE TABLE ex(id int, r int4range, EXCLUDE USING gist(r WITH &&))",
    "INSERT INTO ex VALUES (1,'[1,5)'),(2,'[5,9)')",
  ],
  [{ sql: "UPDATE ex SET r='[2,6)' WHERE id=2" }, { sql: "SELECT id,r::text FROM ex ORDER BY id", query: true }],
);
parity(
  "#996 exclusion permits NULL and empty ranges",
  [
    "CREATE TABLE ex(r int4range, EXCLUDE USING gist(r WITH &&))",
    "INSERT INTO ex VALUES(NULL),(NULL),('empty'),('empty')",
  ],
  "SELECT r::text FROM ex ORDER BY r",
);
sequenceParity(
  "#996 deferred exclusion can be repaired before commit",
  [
    "CREATE TABLE ex(id int,r int4range, CONSTRAINT ex_overlap EXCLUDE USING gist(r WITH &&) DEFERRABLE INITIALLY DEFERRED)",
    "INSERT INTO ex VALUES(1,'[1,5)'),(2,'[5,9)')",
  ],
  [
    { sql: "BEGIN" },
    { sql: "UPDATE ex SET r='[3,8)' WHERE id=2" },
    { sql: "UPDATE ex SET r='[1,3)' WHERE id=1" },
    { sql: "SET CONSTRAINTS ex_overlap IMMEDIATE" },
    { sql: "COMMIT" },
    { sql: "SELECT id,r::text FROM ex ORDER BY id", query: true },
  ],
);
sequenceParity(
  "#1080 storage parameters roll back",
  ["CREATE TABLE opts(id int) WITH(fillfactor=80)"],
  [
    { sql: "BEGIN" },
    { sql: "ALTER TABLE opts SET(fillfactor=60)" },
    { sql: "ROLLBACK" },
    { sql: "SELECT reloptions FROM pg_class WHERE relname='opts'", query: true },
  ],
);
parity(
  "#1080 CTAS preserves reloptions",
  ["CREATE TABLE opts WITH(fillfactor=70) AS SELECT 1 AS id"],
  "SELECT reloptions FROM pg_class WHERE relname='opts'",
);
errorParity(
  "#1080 RESET rejects assigned values",
  ["CREATE TABLE opts(id int)"],
  "ALTER TABLE opts RESET(fillfactor=80)",
);
sequenceParity(
  "#990 CTE shadows a table name inside a view",
  ["CREATE TABLE shadow(id int)", "CREATE VIEW shadow_view AS WITH shadow AS (SELECT 1 AS id) SELECT * FROM shadow"],
  [{ sql: "DROP TABLE shadow" }, { sql: "SELECT * FROM shadow_view", query: true }],
);
errorParity(
  "#993 cached descriptor rejects varchar typmod change",
  ["CREATE TABLE ps(v varchar(10))", "PREPARE p AS SELECT * FROM ps", "ALTER TABLE ps ALTER COLUMN v TYPE varchar(20)"],
  "EXECUTE p",
);
errorParity(
  "#993 cached descriptor rejects renamed output column",
  ["CREATE TABLE ps(v int)", "PREPARE p AS SELECT * FROM ps", "ALTER TABLE ps RENAME COLUMN v TO renamed"],
  "EXECUTE p",
);
sequenceParity("#997 PREPARE TRANSACTION outside a block is a no-op", [], [{ sql: "PREPARE TRANSACTION 'outside'" }]);
errorParity(
  "#996 noncommutative operator cannot enforce exclusion",
  [],
  "CREATE TABLE ex(r int4range,EXCLUDE USING gist(r WITH @>))",
);
parity(
  "#1080 partition storage options survive parsing",
  [
    "CREATE TABLE p(id int) PARTITION BY RANGE(id)",
    "CREATE TABLE p0 PARTITION OF p FOR VALUES FROM(0) TO(10) WITH(fillfactor=70)",
  ],
  "SELECT reloptions FROM pg_class WHERE relname='p0'",
);
sequenceParity(
  "#995 UNIQUE USING INDEX retains deferrability",
  [
    "CREATE TABLE du(pos int)",
    "CREATE UNIQUE INDEX du_idx ON du(pos)",
    "ALTER TABLE du ADD CONSTRAINT du_key UNIQUE USING INDEX du_idx DEFERRABLE INITIALLY DEFERRED",
    "INSERT INTO du VALUES(1),(2)",
  ],
  [{ sql: "UPDATE du SET pos=3-pos" }, { sql: "SELECT pos FROM du ORDER BY pos", query: true }],
);
errorParity(
  "#996 ON CONFLICT DO UPDATE rejects exclusion arbiter",
  ["CREATE TABLE ex(r int4range, CONSTRAINT no_overlap EXCLUDE USING gist(r WITH &&))"],
  "INSERT INTO ex VALUES('[1,5)') ON CONFLICT ON CONSTRAINT no_overlap DO UPDATE SET r=excluded.r",
);
sequenceParity(
  "#996 untargeted ON CONFLICT handles exclusion",
  ["CREATE TABLE ex(r int4range, EXCLUDE USING gist(r WITH &&))", "INSERT INTO ex VALUES('[1,5)')"],
  [
    { sql: "INSERT INTO ex VALUES('[3,8)'),('[5,9)') ON CONFLICT DO NOTHING" },
    { sql: "SELECT r::text FROM ex ORDER BY r", query: true },
  ],
);
errorParity(
  "#996 dropping btree_gist restrict protects exclusion dependencies",
  [
    "CREATE EXTENSION btree_gist",
    "CREATE TABLE booking(room int,during int4range,EXCLUDE USING gist(room WITH =, during WITH &&))",
  ],
  "DROP EXTENSION btree_gist",
);
errorParity(
  "#990 view dependency survives a table rename",
  ["CREATE TABLE dv(id int)", "CREATE VIEW dvv AS SELECT * FROM dv", "ALTER TABLE dv RENAME TO renamed"],
  "DROP TABLE renamed",
);
sequenceParity(
  "#990 cascade follows renamed dependency identity",
  ["CREATE TABLE dv(id int)", "CREATE VIEW dvv AS SELECT * FROM dv", "ALTER TABLE dv RENAME TO renamed"],
  [
    { sql: "DROP TABLE renamed CASCADE" },
    { sql: "SELECT relname FROM pg_class WHERE relname IN('renamed','dvv')", query: true },
  ],
);
parity(
  "#990 views over virtual catalogs remain supported",
  ["CREATE VIEW relations AS SELECT relname FROM pg_class"],
  "SELECT count(*)::int FROM relations WHERE relname='relations'",
);
sequenceParity(
  "#1083 failed inserts preserve sequence advances",
  ["CREATE TABLE seqrows(id serial PRIMARY KEY,v int CHECK(v>0))"],
  [
    { sql: "INSERT INTO seqrows(v) VALUES(1),(-1)" },
    { sql: "INSERT INTO seqrows(v) VALUES(2)" },
    { sql: "SELECT * FROM seqrows", query: true },
  ],
);
sequenceParity(
  "#1083 rollback preserves setval false for every changed sequence",
  ["CREATE SEQUENCE firstseq", "CREATE SEQUENCE secondseq"],
  [
    { sql: "BEGIN" },
    { sql: "SAVEPOINT before_values" },
    { sql: "SELECT setval('firstseq',8,false),setval('secondseq',15,false)", query: true },
    { sql: "ROLLBACK TO before_values" },
    { sql: "SELECT nextval('firstseq'),nextval('secondseq')", query: true },
    { sql: "ROLLBACK TO before_values" },
    { sql: "SELECT nextval('firstseq'),nextval('secondseq')", query: true },
    { sql: "ROLLBACK" },
  ],
);
sequenceParity(
  "#993 result descriptor inference never advances a live sequence",
  ["CREATE SEQUENCE s", "PREPARE p AS SELECT nextval('s') AS id"],
  [
    { sql: "SELECT last_value,is_called FROM s", query: true },
    { sql: "EXECUTE p", query: true },
    { sql: "EXECUTE p", query: true },
    { sql: "SELECT last_value,is_called FROM s", query: true },
  ],
);
sequenceParity(
  "#993 runtime expression failures occur at EXECUTE",
  [],
  [{ sql: "PREPARE p AS SELECT 1/0" }, { sql: "EXECUTE p" }],
);
sequenceParity(
  "#993 descriptor binding does not invoke volatile SQL functions",
  [
    "CREATE TABLE calls(n int)",
    "INSERT INTO calls VALUES(0)",
    "CREATE FUNCTION tick() RETURNS int LANGUAGE sql VOLATILE AS $$ UPDATE calls SET n=n+1 RETURNING n $$",
    "PREPARE p AS SELECT tick() AS n",
  ],
  [
    { sql: "SELECT n FROM calls", query: true },
    { sql: "EXECUTE p", query: true },
    { sql: "SELECT n FROM calls", query: true },
  ],
);
sequenceParity(
  "#1080 invalid reloptions leave no serial sequence behind",
  [],
  [
    { sql: "CREATE TABLE badopts(id serial) WITH(fillfactor=101)" },
    { sql: "SELECT relname FROM pg_class WHERE relname IN('badopts','badopts_id_seq')", query: true },
  ],
);
