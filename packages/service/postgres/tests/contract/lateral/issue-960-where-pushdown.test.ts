import { parity, queryErrorParity } from "../helpers.ts";

// #960: a WHERE conjunct that reads only the left-hand relation of a LATERAL join is applied to that
// relation before the lateral function or subquery runs for a row, so it can guard an erroring call.
// PostgreSQL does this by pushing the single-relation qual down to the scan of `root`; the
// emulator used to run the function for every left row first and raised `cannot extract elements
// from an object`.

const ROOT_OBJECT = "WITH root AS (SELECT '{\"x\":1}'::jsonb AS v)";

parity(
  "WHERE on the left relation guards a LATERAL jsonb_array_elements ... WITH ORDINALITY (#960)",
  [],
  `${ROOT_OBJECT}
   SELECT el FROM root, LATERAL jsonb_array_elements(root.v) WITH ORDINALITY AS t(el, ordinality)
   WHERE root.v IS NOT NULL AND jsonb_typeof(root.v) = 'array'`,
);

parity(
  "the guard also holds with CROSS JOIN LATERAL and an explicit alias (#960)",
  [],
  `${ROOT_OBJECT}
   SELECT t.el FROM root CROSS JOIN LATERAL jsonb_array_elements(root.v) AS t(el)
   WHERE jsonb_typeof(root.v) = 'array'`,
);

parity(
  "a guard keeps the array rows and drops the object rows (#960)",
  [
    "CREATE TABLE docs (id int, v jsonb)",
    "INSERT INTO docs VALUES (1, '[10,20]'), (2, '{\"a\":1}'), (3, '[30]'), (4, '5'), (5, NULL)",
  ],
  `SELECT d.id, t.el FROM docs d, LATERAL jsonb_array_elements(d.v) AS t(el)
   WHERE jsonb_typeof(d.v) = 'array' ORDER BY d.id, t.el::text`,
);

parity(
  "the guard on a comma join with a lateral jsonb_each (#960)",
  ["CREATE TABLE docs (id int, v jsonb)", "INSERT INTO docs VALUES (1, '[10,20]'), (2, '{\"a\":1,\"b\":2}'), (3, '7')"],
  `SELECT d.id, e.key FROM docs d, LATERAL jsonb_each(d.v) AS e
   WHERE jsonb_typeof(d.v) = 'object' ORDER BY d.id, e.key`,
);

// the polymorphic json_each helper of the issue: one branch per jsonb_typeof, each guarded in WHERE
parity(
  "polymorphic each over arrays and objects, guarded per branch (#960)",
  [
    "CREATE TABLE docs (id int, v jsonb)",
    "INSERT INTO docs VALUES (1, '[10,20]'), (2, '{\"a\":1,\"b\":2}'), (3, '\"s\"'), (4, NULL)",
  ],
  `SELECT id, k, val FROM (
     SELECT d.id AS id, t.ordinality::text AS k, t.el AS val
       FROM docs d, LATERAL jsonb_array_elements(d.v) WITH ORDINALITY AS t(el, ordinality)
      WHERE d.v IS NOT NULL AND jsonb_typeof(d.v) = 'array'
     UNION ALL
     SELECT d.id, e.key, e.value
       FROM docs d, LATERAL jsonb_each(d.v) AS e
      WHERE d.v IS NOT NULL AND jsonb_typeof(d.v) = 'object'
   ) u ORDER BY id, k`,
);

parity(
  "the guard on the left of an INNER JOIN LATERAL ... ON true (#960)",
  ["CREATE TABLE docs (id int, v jsonb)", "INSERT INTO docs VALUES (1, '[1,2]'), (2, '{\"a\":1}')"],
  `SELECT d.id, t.el FROM docs d JOIN LATERAL jsonb_array_elements(d.v) AS t(el) ON true
   WHERE jsonb_typeof(d.v) = 'array' ORDER BY d.id, t.el::text`,
);

// A LEFT JOIN keeps its left rows: the WHERE on the left side is still pushed below the join, but
// a predicate on the nullable side must stay above it.
parity(
  "a left-side guard under LEFT JOIN LATERAL keeps non-matching left rows out (#960)",
  ["CREATE TABLE docs (id int, v jsonb)", "INSERT INTO docs VALUES (1, '[1,2]'), (2, '{\"a\":1}'), (3, '[]')"],
  `SELECT d.id, t.el FROM docs d LEFT JOIN LATERAL jsonb_array_elements(d.v) AS t(el) ON true
   WHERE jsonb_typeof(d.v) = 'array' ORDER BY d.id, t.el::text`,
);

parity(
  "a WHERE on the nullable side of a LEFT JOIN LATERAL is not pushed below the join (#960)",
  ["CREATE TABLE docs (id int, v jsonb)", "INSERT INTO docs VALUES (1, '[1,2]'), (2, '[]'), (3, '[3]')"],
  `SELECT d.id, t.el FROM docs d LEFT JOIN LATERAL jsonb_array_elements(d.v) AS t(el) ON true
   WHERE t.el IS NULL ORDER BY d.id`,
);

// the guard must not hide a real error on a row that passes it
queryErrorParity(
  "a row that passes the guard still raises the function's own error (#960)",
  ["CREATE TABLE docs (id int, v jsonb)", "INSERT INTO docs VALUES (1, '[1]'), (2, '{\"a\":1}')"],
  `SELECT d.id FROM docs d, LATERAL jsonb_array_elements(d.v) AS t(el)
   WHERE d.id >= 1`,
);

parity(
  "a lateral subquery behind a left-side guard (#960)",
  ["CREATE TABLE docs (id int, n int)", "INSERT INTO docs VALUES (1, 4), (2, 0), (3, 2)"],
  `SELECT d.id, s.q FROM docs d, LATERAL (SELECT 12 / d.n AS q) s WHERE d.n <> 0 ORDER BY d.id`,
);

parity(
  "a guard that reads two earlier items of a comma list (#960)",
  [
    "CREATE TABLE docs (id int, v jsonb)",
    "CREATE TABLE flags (id int, want text)",
    "INSERT INTO docs VALUES (1, '[1,2]'), (2, '{\"a\":1}')",
    "INSERT INTO flags VALUES (1, 'array'), (2, 'array')",
  ],
  `SELECT d.id, t.el FROM docs d, flags f, LATERAL jsonb_array_elements(d.v) AS t(el)
   WHERE f.id = d.id AND jsonb_typeof(d.v) = f.want ORDER BY d.id, t.el::text`,
);

parity(
  "the json (not jsonb) function behind the same guard (#960)",
  ["CREATE TABLE docs (id int, v json)", "INSERT INTO docs VALUES (1, '[1,2]'), (2, '{\"a\":1}'), (3, NULL)"],
  `SELECT d.id, t.el::text FROM docs d, LATERAL json_array_elements(d.v) AS t(el)
   WHERE json_typeof(d.v) = 'array' ORDER BY d.id, 2`,
);

queryErrorParity(
  "jsonb_array_elements on a scalar names it in the message (#960)",
  [],
  "SELECT * FROM jsonb_array_elements('5'::jsonb)",
);
queryErrorParity(
  "jsonb_array_elements on an object without a guard still fails (#960)",
  [],
  "SELECT * FROM jsonb_array_elements('{\"a\":1}'::jsonb)",
);
