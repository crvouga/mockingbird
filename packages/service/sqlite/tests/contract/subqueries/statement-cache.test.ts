import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { parity, sequenceParity } from "../helpers.ts";

parity(
  "uncorrelated subquery is evaluated once per SELECT",
  ["CREATE TABLE t(n)", "INSERT INTO t VALUES(1),(2),(3)"],
  "SELECT count(DISTINCT r) AS n FROM (SELECT (SELECT random()) AS r FROM t)",
);
parity(
  "local table column binding shadows the outer row",
  ["CREATE TABLE t(n)", "INSERT INTO t VALUES(1),(2),(3)"],
  "SELECT n,n IN (SELECT n FROM t WHERE n>1) AS found FROM t ORDER BY n",
);
parity(
  "correlated qualified subquery sees each outer row",
  ["CREATE TABLE t(n)", "INSERT INTO t VALUES(1),(2),(3)"],
  "SELECT o.n,(SELECT count(*) FROM t AS i WHERE i.n<o.n) AS prior FROM t AS o ORDER BY o.n",
);
parity(
  "correlated unqualified names are not cached",
  ["CREATE TABLE t(n)", "CREATE TABLE other(x)", "INSERT INTO t VALUES(1),(2),(3)", "INSERT INTO other VALUES(2)"],
  "SELECT n,EXISTS(SELECT 1 FROM other WHERE x=n) AS found FROM t ORDER BY n",
);
parity(
  "recursive CTE bindings stay dynamic",
  [],
  "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n IN (SELECT n) LIMIT 4) SELECT * FROM r",
);
parity(
  "nested subquery with an outer reference stays correlated",
  ["CREATE TABLE t(n)", "INSERT INTO t VALUES(1),(2),(3)"],
  "SELECT o.n,(SELECT (SELECT o.n) FROM t AS i LIMIT 1) AS nested FROM t AS o ORDER BY o.n",
);
parity(
  "materialized CTE subqueries retain their own binding",
  [],
  "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r LIMIT 4) SELECT n,n IN (SELECT n FROM r WHERE n>2) AS found FROM r",
);
parity(
  "local table subquery is reused even with a volatile expression",
  ["CREATE TABLE t(n)", "INSERT INTO t VALUES(1),(2),(3)"],
  "SELECT count(DISTINCT r) AS n FROM (SELECT (SELECT random() FROM t LIMIT 1) AS r FROM t)",
);
sequenceParity(
  "subquery cache does not outlive statement or table mutation",
  ["CREATE TABLE t(n)", "CREATE TABLE u(n)", "INSERT INTO t VALUES(1),(2)", "INSERT INTO u VALUES(1)"],
  [
    { sql: "SELECT n,n IN (SELECT n FROM u) AS found FROM t ORDER BY n", query: true },
    { sql: "UPDATE u SET n=2" },
    { sql: "SELECT n,n IN (SELECT n FROM u) AS found FROM t ORDER BY n", query: true },
  ],
);
test("prepared SELECT refreshes uncorrelated subquery after writes", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(n); CREATE TABLE u(n); INSERT INTO t VALUES(1),(2); INSERT INTO u VALUES(1)");
  const query = db.prepare("SELECT n FROM t WHERE n IN (SELECT n FROM u)");
  expect(query.all()).toEqual([{ n: 1 }]);
  db.exec("UPDATE u SET n=2");
  expect(query.all()).toEqual([{ n: 2 }]);
  db.close();
});
