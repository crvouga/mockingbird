import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { parity, queryErrorParity } from "../helpers.ts";

parity(
  "ICU named collation orders mixed case",
  [],
  `SELECT x FROM (VALUES ('b'), ('B'), ('a')) t(x) ORDER BY x COLLATE "und-x-icu"`,
);
parity(
  "C collation retains byte ordering",
  [],
  `SELECT x FROM (VALUES ('b'), ('B'), ('a')) t(x) ORDER BY x COLLATE "C"`,
);
queryErrorParity("unknown collation is not silently ignored", [], `SELECT 'a' COLLATE "nope"`);
test("nondeterministic ICU comparison and uniqueness (native oracle contract runs separately)", () => {
  const db = new Database();
  db.exec("CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)");
  expect(db.query("SELECT 'A' = 'a' COLLATE ci AS same")).toEqual([{ same: true }]);
  db.exec("CREATE TABLE names (name text COLLATE ci UNIQUE)");
  db.exec("INSERT INTO names VALUES ('A')");
  expect(() => db.exec("INSERT INTO names VALUES ('a')")).toThrow();
});
test("en_US locale sorts linguistically", () => {
  const db = new Database();
  expect(db.query(`SELECT x FROM (VALUES ('b'), ('B'), ('a')) t(x) ORDER BY x COLLATE "en_US"`)).toEqual([
    { x: "a" },
    { x: "b" },
    { x: "B" },
  ]);
});
