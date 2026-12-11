import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { parity } from "../helpers.ts";

const setup = [
  "CREATE TABLE a(id INTEGER, x TEXT COLLATE NOCASE)",
  "CREATE TABLE b(bid INTEGER, y TEXT)",
  "CREATE TABLE c(cid INTEGER)",
  "INSERT INTO a VALUES(2,'B'),(1,'A'),(3,NULL)",
  "INSERT INTO b VALUES(1,'a'),(2,'b'),(2,'B'),(NULL,'A')",
  "INSERT INTO c VALUES(2),(1)",
];
for (const from of ["a,b,c", "c,a,b", "b,c,a"]) {
  for (const where of [
    "a.id=b.bid AND b.bid=c.cid AND a.id IN (1,2)",
    "a.x=b.y AND a.id=c.cid",
    "a.id=b.bid AND (c.cid=1 OR c.cid=2)",
    "a.id BETWEEN 1 AND 2 AND b.bid IS NOT NULL AND c.cid=2",
  ]) {
    parity(
      `WHERE join preserves ordered cells: ${from}, ${where}`,
      setup,
      `SELECT * FROM ${from} WHERE ${where} ORDER BY a.id,b.bid,b.y COLLATE BINARY,c.cid`,
    );
  }
}
parity(
  "WHERE optimization preserves LEFT JOIN null rows",
  setup,
  "SELECT a.id,b.bid FROM a LEFT JOIN b ON a.id=b.bid WHERE b.bid IS NULL",
);
parity(
  "WHERE projection aliases keep ordinary name binding",
  setup,
  "SELECT a.id+1 AS result FROM a,b WHERE result=3 AND b.bid=a.id",
);
parity(
  "WHERE filters on an empty input retain the result shape",
  [...setup, "DELETE FROM b"],
  "SELECT * FROM a,b,c WHERE a.id=b.bid AND b.bid=c.cid",
);

test("selective predicates bound a twelve-table join", () => {
  const db = new Database();
  try {
    for (let i = 0; i < 12; i++) {
      db.exec(`CREATE TABLE t${i}(id${i} INTEGER PRIMARY KEY)`);
      for (let id = 0; id < 10; id++) db.exec(`INSERT INTO t${i} VALUES(${id})`);
    }
    const from = Array.from({ length: 12 }, (_, i) => `t${i}`)
      .reverse()
      .join(",");
    const where = ["id0=3", ...Array.from({ length: 11 }, (_, i) => `id${i}=id${i + 1}`)].join(" AND ");
    expect(db.query(`SELECT id0,id11 FROM ${from} WHERE ${where}`)).toEqual([{ id0: 3, id11: 3 }]);
  } finally {
    db.close();
  }
}, 5000);
