import { parity } from "../helpers.ts";

const setup = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER)",
  "INSERT INTO t VALUES(1,25,80),(2,70,90),(3,98,60)",
];

for (const indexed of [false, true]) {
  const schema = [...setup, ...(indexed ? ["CREATE INDEX t_a ON t(a)"] : [])];
  for (const predicate of [
    "a=98 AND a=24 AND a=25",
    "a=25 AND a=25",
    "id=1 AND id=2",
    "id=1 AND rowid=2",
    "rowid=1 AND _rowid_=2",
    "a=25 AND rowid=2",
    "a BETWEEN 68 AND b",
    "a BETWEEN b AND 100",
    "a BETWEEN b-10 AND b+10",
    "a BETWEEN 20 AND 80",
  ]) {
    for (const projection of ["id", "sum(id) AS total"]) {
      parity(
        `residual predicates ${indexed ? "indexed" : "automatic"}: ${projection} WHERE ${predicate}`,
        schema,
        `SELECT ${projection} FROM t WHERE ${predicate}`,
      );
    }
  }
}
