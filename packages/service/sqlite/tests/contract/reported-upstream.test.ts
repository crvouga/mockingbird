import { errorParity, parity } from "./helpers.ts";

parity(
  "#1085 SQLLogicTest compounds associate left to right",
  [],
  "SELECT 1 AS n EXCEPT SELECT 2 UNION SELECT 3 ORDER BY n",
);
parity(
  "#1085 SQLLogicTest INTERSECT and UNION have equal precedence",
  [],
  "SELECT 1 AS n UNION SELECT 2 INTERSECT SELECT 2",
);
parity(
  "#1085 GROUP BY and HAVING prefer source columns to colliding output aliases",
  ["CREATE TABLE t(a,b)", "INSERT INTO t VALUES (1,2),(1,3),(2,5)"],
  "SELECT -a AS a,count(*) AS n FROM t GROUP BY a HAVING a>0 ORDER BY a",
);

errorParity(
  "#1085 SQLLogicTest duplicate view exact diagnostic",
  ["CREATE VIEW view1 AS SELECT 1"],
  "CREATE VIEW view1 AS SELECT 2",
);
