import { expect, test } from "bun:test";
import { Database } from "../../src/api/database.ts";

test("#1083 sync failed statements abort until rollback, and COMMIT reports rollback", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id int PRIMARY KEY); BEGIN; INSERT INTO t VALUES(1)");
  expect(() => db.exec("INSERT INTO t VALUES(1)")).toThrow();
  expect(() => db.query("SELECT 1")).toThrow(expect.objectContaining({ sqlState: "25P02" }));
  expect(db.prepare("COMMIT").run().command).toBe("ROLLBACK");
  expect(db.query("SELECT * FROM t")).toEqual([]);
  db.close();
});

test("#1083 parse failures abort a sync transaction and ROLLBACK TO recovers repeatedly", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id int PRIMARY KEY); BEGIN; SAVEPOINT s");
  expect(() => db.prepare("SELECT FROM")).toThrow();
  expect(() => db.exec("SELECT 1")).toThrow(expect.objectContaining({ sqlState: "25P02" }));
  db.exec("ROLLBACK TO s; INSERT INTO t VALUES(1); ROLLBACK TO s; INSERT INTO t VALUES(2); ROLLBACK TO s; COMMIT");
  expect(db.query("SELECT * FROM t")).toEqual([]);
  db.close();
});

test("#1083 SQL PREPARE and DEALLOCATE survive rollback", () => {
  const db = new Database();
  db.exec("BEGIN; PREPARE p AS SELECT 42 AS n; ROLLBACK");
  expect(db.query("EXECUTE p")).toEqual([{ n: 42 }]);
  db.exec("BEGIN; DEALLOCATE p; ROLLBACK");
  expect(() => db.query("EXECUTE p")).toThrow(expect.objectContaining({ sqlState: "26000" }));
  db.close();
});

test("#1083 failed multirow statement is atomic but sequence allocation survives", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id serial PRIMARY KEY,n int UNIQUE); BEGIN; SAVEPOINT s");
  expect(() => db.exec("INSERT INTO t(n) VALUES(1),(1)")).toThrow();
  db.exec("ROLLBACK TO s");
  expect(db.query("SELECT * FROM t")).toEqual([]);
  expect(db.query("INSERT INTO t(n) VALUES(2) RETURNING id")).toEqual([{ id: 3 }]);
  db.exec("COMMIT");
  db.close();
});
