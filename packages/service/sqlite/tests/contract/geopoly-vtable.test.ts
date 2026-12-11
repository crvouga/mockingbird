import { expect, test } from "bun:test";
import { Database } from "../../src/index.ts";
import { expectParity } from "../harness/assert.ts";
import { matrixBoth } from "../harness/matrix.ts";

const square = "'[[0,0],[4,0],[4,4],[0,4],[0,0]]'";
const small = "'[[1,1],[2,1],[2,2],[1,2],[1,1]]'";
const setup = "CREATE VIRTUAL TABLE shapes USING geopoly(label,n)";

function sequence(name: string, statements: string[]): void {
  matrixBoth(`Geopoly virtual table: ${name}`, (memory, sqlite) => {
    for (const sql of statements) {
      const a = memory.query(sql);
      const b = sqlite.query(sql);
      expectParity(a, b, { ignoreWriteCounters: true, ignoreSession: true, ignoreErrorPhase: true });
    }
  });
}

sequence("geometry predicates and float32 binary storage", [
  setup,
  `INSERT INTO shapes VALUES(${square},'large',4),(${small},'small',1)`,
  "SELECT rowid,typeof(_shape),hex(_shape),geopoly_area(_shape),label,n FROM shapes ORDER BY rowid",
  `SELECT label FROM shapes WHERE geopoly_within(_shape,${square}) ORDER BY label`,
  `SELECT label,geopoly_overlap(_shape,${small}) FROM shapes ORDER BY label`,
  "SELECT geopoly_json(geopoly_group_bbox(_shape)) FROM shapes",
]);
sequence("insert returning observes preconversion values and native rowid placeholder", [
  setup,
  `INSERT INTO shapes VALUES(${square},'a',1) RETURNING rowid,typeof(_shape),label,n`,
  `INSERT INTO shapes(rowid,_shape,label) VALUES(8,${small},'b') RETURNING *`,
  "SELECT rowid,typeof(_shape),label,n FROM shapes ORDER BY rowid",
]);
sequence("update/delete and INSERT SELECT", [
  setup,
  `INSERT INTO shapes VALUES(${square},'a',1)`,
  "INSERT INTO shapes SELECT _shape,'b',n+1 FROM shapes",
  "UPDATE shapes SET (label,n)=(upper(label),n+10)",
  "UPDATE shapes SET _shape=geopoly_xform(_shape,1,0,0,1,3,5) WHERE rowid=2",
  "SELECT rowid,label,n,geopoly_json(_shape) FROM shapes ORDER BY rowid",
  "DELETE FROM shapes WHERE geopoly_contains_point(_shape,0,0)",
  "SELECT rowid,label,n FROM shapes",
]);
sequence("rowid unique conflicts and replacement", [
  setup,
  `INSERT INTO shapes(rowid,_shape,label) VALUES(9,${square},'a')`,
  `INSERT INTO shapes(rowid,_shape) VALUES(9,${small})`,
  `INSERT OR IGNORE INTO shapes(rowid,_shape) VALUES(9,${small})`,
  `INSERT OR REPLACE INTO shapes(rowid,_shape,label) VALUES(9,${small},'b')`,
  "SELECT rowid,label,geopoly_area(_shape) FROM shapes",
  `INSERT INTO shapes(rowid,_shape) VALUES('10',${square})`,
  `INSERT INTO shapes(rowid,_shape) VALUES(2.5,${square})`,
  "SELECT rowid,label FROM shapes ORDER BY rowid",
]);
sequence("rowid mutation requires a valid explicit shape", [
  setup,
  `INSERT INTO shapes VALUES(${square},'a',1),(${small},'b',2)`,
  "UPDATE shapes SET rowid=10 WHERE rowid=1",
  `UPDATE shapes SET rowid=10,_shape=${small} WHERE rowid=1`,
  `UPDATE OR IGNORE shapes SET rowid=10,_shape=${square} WHERE rowid=2`,
  "SELECT rowid,label,geopoly_area(_shape) FROM shapes ORDER BY rowid",
]);
sequence("statement rollback and savepoint rollback preserve geometry", [
  setup,
  `INSERT INTO shapes VALUES(${square},'a',1)`,
  `INSERT INTO shapes VALUES(${small},'b',2),(NULL,'invalid',3)`,
  "SELECT rowid,label FROM shapes",
  "SAVEPOINT before_change",
  `UPDATE shapes SET _shape=${small},label='changed'`,
  "ROLLBACK TO before_change",
  "RELEASE before_change",
  "SELECT rowid,label,geopoly_area(_shape) FROM shapes",
]);
sequence("malformed inputs follow native parser status", [
  setup,
  "INSERT INTO shapes VALUES(NULL,'null',1)",
  "INSERT INTO shapes VALUES('[]','empty',2)",
  "INSERT INTO shapes VALUES('bad','nonarray',3)",
  "INSERT INTO shapes VALUES(x'0000','shortblob',4)",
  "INSERT INTO shapes VALUES(zeroblob(28),'longblob',5)",
  "SELECT rowid,typeof(_shape),geopoly_json(_shape),label FROM shapes ORDER BY rowid",
]);
sequence("schema, columns and unsupported native SQL", [
  setup,
  "PRAGMA table_info(shapes)",
  "PRAGMA table_xinfo(shapes)",
  "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name='shapes'",
  `INSERT INTO shapes(unknown,_shape) VALUES(1,${square})`,
  "INSERT INTO shapes VALUES(1,2)",
  `INSERT INTO shapes VALUES(${square},'a',1) ON CONFLICT DO NOTHING`,
  "UPDATE shapes SET unknown=1",
  "UPDATE shapes SET n=1 RETURNING n",
  "DELETE FROM shapes RETURNING rowid",
  "CREATE VIRTUAL TABLE duplicate USING geopoly(_shape)",
]);
sequence("declared aux types do not coerce stored values", [
  "CREATE VIRTUAL TABLE shapes USING geopoly(label TEXT,n INTEGER)",
  `INSERT INTO shapes VALUES(${square},42,'007')`,
  "SELECT typeof(label),label,typeof(n),n FROM shapes",
  "PRAGMA table_info(shapes)",
]);
sequence("big rowids remain exact", [
  setup,
  `INSERT INTO shapes(rowid,_shape,label) VALUES(9007199254740993,${square},'big')`,
  "SELECT rowid,quote(rowid),label FROM shapes",
]);

test("Geopoly snapshots clone rows and isolate in-memory forks", () => {
  const database = new Database();
  database.exec(`${setup}; INSERT INTO shapes VALUES(${square},'original',1)`);
  const snapshot = database.snapshot();
  const fork = snapshot.open();
  fork.exec(`UPDATE shapes SET _shape=${small},label='fork'`);
  expect(database.prepare("SELECT label,geopoly_area(_shape) AS area FROM shapes").all()).toEqual([
    { label: "original", area: 16 },
  ]);
  expect(fork.prepare("SELECT label,geopoly_area(_shape) AS area FROM shapes").all()).toEqual([
    { label: "fork", area: 1 },
  ]);
  fork.close();
  database.close();
});

test("Geopoly random rowid allocation at INT64_MAX fails explicitly without mutation", () => {
  const database = new Database();
  database.exec(`${setup}; INSERT INTO shapes(rowid,_shape,label) VALUES(9223372036854775807,${square},'max')`);
  expect(() => database.exec(`INSERT INTO shapes VALUES(${small},'next',2)`)).toThrow(
    "Unsupported SQLite feature: Geopoly random rowid allocation after INT64_MAX",
  );
  expect(database.prepare("SELECT count(*) AS n FROM shapes").get()).toEqual({ n: 1 });
  database.close();
});

test("Geopoly logical counters and explicit physical-format limits", () => {
  const database = new Database();
  database.exec(`${setup}; INSERT INTO shapes VALUES(${square},'a',1)`);
  expect(database.query("SELECT changes() AS n,total_changes() AS total,last_insert_rowid() AS id")).toEqual([
    { n: 1, total: 1, id: 1 },
  ]);
  expect(() => database.snapshot().encode()).toThrow(
    "Unsupported SQLite feature: SQLM encoding of Geopoly virtual tables",
  );
  for (const suffix of ["node", "parent", "rowid"])
    expect(() => database.query(`SELECT * FROM shapes_${suffix}`)).toThrow(
      "Unsupported SQLite feature: Geopoly physical R-Tree shadow tables",
    );
  expect(database.query("SELECT count(*) AS n FROM shapes")).toEqual([{ n: 1 }]);
  database.close();
});
