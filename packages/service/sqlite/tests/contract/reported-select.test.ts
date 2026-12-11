import { Database as Oracle } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Database } from "../../src/index.ts";
import { runInternal } from "../fuzz/fast-path-helpers.ts";

function selectParity(sql: string, setup: string[] = []): void {
  test(sql, () => {
    const oracle = new Oracle(":memory:");
    const memory = new Database();
    try {
      for (const statement of setup) {
        oracle.exec(statement);
        memory.exec(statement);
      }
      const expected = oracle.prepare(sql).all();
      for (const forceFullSelect of [false, true]) {
        expect(runInternal(memory, sql, { forceFullSelect }).rows).toEqual(expected);
      }
    } finally {
      oracle.close();
      memory.close();
    }
  });
}

function invalidSelect(sql: string, setup: string[] = []): void {
  test(sql, () => {
    const oracle = new Oracle(":memory:");
    const memory = new Database();
    try {
      for (const statement of setup) {
        oracle.exec(statement);
        memory.exec(statement);
      }
      let message = "";
      try {
        oracle.prepare(sql).all();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      for (const forceFullSelect of [false, true]) {
        expect(() => runInternal(memory, sql, { forceFullSelect })).toThrow(message);
      }
    } finally {
      oracle.close();
      memory.close();
    }
  });
}

describe("reported SELECT parity", () => {
  describe("#1037 recursive queue limits", () => {
    for (const tail of ["LIMIT 3", "LIMIT 0", "LIMIT -1", "LIMIT 3 OFFSET 2", "LIMIT 2 OFFSET 20"])
      selectParity(
        `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 8 ${tail}) SELECT n FROM c`,
      );
    selectParity("WITH RECURSIVE c(n) AS (SELECT 1 UNION SELECT n FROM c LIMIT 3) SELECT n FROM c");
    for (const tail of ["LIMIT 3", "LIMIT 3 OFFSET 2", "ORDER BY 1 DESC LIMIT 3"])
      selectParity(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c ${tail}) SELECT n FROM c`);
    selectParity(
      "WITH RECURSIVE c(n) AS (SELECT 1 UNION SELECT 1 UNION SELECT n + 1 FROM c WHERE n < 3 LIMIT 3) SELECT n FROM c",
    );
  });

  describe("#1039 declared collations with and without indexes", () => {
    for (const index of [[], ["CREATE INDEX a_idx ON t(a)", "CREATE INDEX r_idx ON t(r)"]]) {
      const setup = [
        "CREATE TABLE t(a TEXT COLLATE NOCASE, r TEXT COLLATE RTRIM)",
        "INSERT INTO t VALUES ('abc', 'x '), ('ABC', 'x'), ('Bcd', 'y')",
        ...index,
      ];
      for (const sql of [
        "SELECT a FROM t WHERE a = 'ABC'",
        "SELECT a FROM t WHERE a IN ('ABC')",
        "SELECT DISTINCT a FROM t",
        "SELECT DISTINCT * FROM t",
        "SELECT a, count(*) AS n FROM t GROUP BY a",
        "SELECT a FROM t ORDER BY a",
        "SELECT a AS label FROM t ORDER BY label",
        "SELECT a FROM t ORDER BY 1",
        "SELECT * FROM t ORDER BY 1",
        "SELECT r FROM t WHERE r = 'x'",
        "SELECT DISTINCT r FROM t",
        "SELECT a FROM t WHERE a = 'ABC' COLLATE BINARY",
        "SELECT a FROM t WHERE a = 'abc' COLLATE NOCASE",
        "SELECT a FROM t WHERE a COLLATE BINARY = 'ABC'",
        "SELECT a FROM (SELECT a FROM t) WHERE a = 'ABC'",
        "SELECT DISTINCT a FROM (SELECT a FROM t)",
        "WITH c AS (SELECT a FROM t) SELECT DISTINCT a FROM c",
        "SELECT a, count(*) AS n FROM (SELECT a FROM t) GROUP BY a",
        "SELECT min(a) AS lo, max(a) AS hi FROM t",
        "SELECT a AS r FROM t ORDER BY r COLLATE NOCASE",
        "SELECT l.a, r.r FROM t AS l JOIN t AS r ON l.a = r.a ORDER BY l.a COLLATE BINARY, r.r COLLATE BINARY",
      ])
        selectParity(sql, setup);
    }
  });

  selectParity("SELECT a AS b FROM alias_order ORDER BY b", [
    "CREATE TABLE alias_order(a TEXT COLLATE NOCASE, b TEXT)",
    "CREATE INDEX alias_b ON alias_order(b)",
    "INSERT INTO alias_order VALUES ('a','z'), ('B','a')",
  ]);

  describe("#1047 bare aggregate columns", () => {
    const setup = [
      "CREATE TABLE t(g TEXT, ts INT, v TEXT)",
      "INSERT INTO t VALUES ('a', 2, 'newest'), ('a', 1, 'oldest'), ('a', 3, 'latest'), ('b', NULL, 'null'), ('b', 4, 'nonnull')",
    ];
    for (const sql of [
      "SELECT g, max(ts) AS m, v FROM t GROUP BY g",
      "SELECT g, min(ts) AS m, v FROM t GROUP BY g",
      "SELECT max(ts) AS m, v FROM t",
      "SELECT min(ts) + 1 AS m, upper(v) AS v FROM t",
      "SELECT count(*) AS c, v FROM t WHERE 0",
      "SELECT count(*) AS c, t.v FROM t WHERE 0",
      "SELECT min(ts) AS m, v FROM t WHERE 0",
      "SELECT min(ts) AS m, v FROM t WHERE g = 'b' AND ts IS NULL",
      "SELECT g, max(ts) AS m, v FROM t GROUP BY g HAVING max(ts) > 2",
      "SELECT max(ts) FILTER (WHERE ts < 3) AS m, v FROM t",
    ])
      selectParity(sql, setup);
  });

  describe("#1052 windows in ORDER BY", () => {
    const setup = ["CREATE TABLE t(x)", "INSERT INTO t VALUES (1), (2), (3)"];
    for (const sql of [
      "SELECT x FROM t ORDER BY row_number() OVER (ORDER BY x DESC)",
      "SELECT x FROM t ORDER BY -row_number() OVER (ORDER BY x)",
      "SELECT x FROM t ORDER BY sum(x) OVER (ORDER BY x) DESC LIMIT 2",
      "SELECT x FROM t WINDOW w AS (ORDER BY x DESC) ORDER BY row_number() OVER w",
      "SELECT x, row_number() OVER (ORDER BY x) AS n FROM t ORDER BY row_number() OVER (ORDER BY x DESC)",
      "SELECT x % 2 AS g, count(*) AS n FROM t GROUP BY g ORDER BY row_number() OVER (ORDER BY count(*) DESC)",
      "SELECT typeof(p) AS t FROM (SELECT percent_rank() OVER (ORDER BY x) AS p FROM t)",
      "SELECT typeof(c) AS t FROM (SELECT cume_dist() OVER (ORDER BY x) AS c FROM t)",
      "SELECT typeof(p) AS t FROM (SELECT percent_rank() OVER () AS p)",
    ])
      selectParity(sql, setup);
  });

  describe("#1070 invalid SELECT validation", () => {
    for (const setup of [["CREATE TABLE t(a, b)"], ["CREATE TABLE t(a, b)", "INSERT INTO t VALUES (1,2)"]]) {
      for (const sql of [
        "WITH c(x) AS (SELECT 1), c(y) AS (SELECT 2) SELECT * FROM c",
        "WITH c(x) AS (SELECT 1), C(y) AS (SELECT 2) SELECT 3",
        "SELECT * FROM t ORDER BY 3",
        "SELECT * FROM t ORDER BY 0",
        "SELECT * FROM t ORDER BY -1",
        "SELECT a FROM t ORDER BY a, 2",
        "SELECT t.a FROM t AS x",
        "SELECT x.a FROM t AS x WHERE t.a = 1",
        "SELECT t.* FROM t AS x",
      ])
        invalidSelect(sql, setup);
    }
    selectParity("SELECT x.a FROM t AS x", ["CREATE TABLE t(a)", "INSERT INTO t VALUES (1)"]);
    invalidSelect("SELECT 1 AS a UNION ALL SELECT 2 ORDER BY 2");
  });

  describe("subquery widths are checked on empty inputs", () => {
    const setup = ["CREATE TABLE t(a)", "CREATE TABLE pair(a,b)"];
    for (const sql of [
      "SELECT 1 FROM t WHERE 1 IN (SELECT 1,2)",
      "SELECT 1 FROM t WHERE 1 IN (SELECT * FROM pair)",
      "SELECT (SELECT 1,2) FROM t",
      "SELECT 1 FROM t WHERE 1 IN (WITH c AS (SELECT 1,2) SELECT * FROM c)",
    ])
      invalidSelect(sql, setup);
    selectParity("SELECT 1 FROM t WHERE (1,2) IN (SELECT 1,2)", setup);
  });

  describe("validation keeps empty-table metadata", () => {
    selectParity("SELECT rowid, body FROM docs WHERE docs MATCH 'hello' ORDER BY rowid", [
      "CREATE VIRTUAL TABLE docs USING fts5(body)",
    ]);
    selectParity("SELECT count(*) AS n, rowid FROM t WHERE 0", ["CREATE TABLE t(id INTEGER PRIMARY KEY)"]);
  });

  describe("#1074 unaliased source labels", () => {
    for (const sql of [
      "SELECT CAST('1' AS INTEGER), 1+1, -5, (SELECT 2), 'a' = 'A' COLLATE NOCASE",
      "SELECT x, sum(x) OVER w FROM (SELECT 1 AS x) WINDOW w AS ()",
      "SELECT 1 +  2, NULL, 'a''b', lower( 'ABC' ), CASE WHEN 1 THEN 2 END",
      "SELECT 1/* comment */+2, (1+2), ((3))",
    ])
      selectParity(sql);
  });
});
