import { parity, queryErrorParity } from "./helpers.ts";

// Differential boundaries around the reported cases. SQLite remains the oracle for values,
// storage classes and SQL quote text, including values that cannot fit in a JS safe integer.
for (const expression of [
  "1.0 + 1",
  "5 * 1.0",
  "4.0 / 2",
  "5.0 % 2",
  "-2.0",
  "round(2)",
  "abs(-2.0)",
  "floor(2)",
  "floor(2.0)",
  "floor('2')",
  "floor('2.0')",
  "ceil(2)",
  "trunc(2)",
  "'5' / 2",
  "'5.0' / 2",
  "'5e0' / 2",
  "'5abc' / 2",
  "'abc' + 0",
  "+'12'",
  "-9223372036854775808 / -1",
  "9223372036854775807 + 1",
  "3037000500 * 3037000500",
]) {
  parity(`#1036 numeric storage: ${expression}`, [], `SELECT ${expression} AS v, typeof(${expression}) AS t`);
}

for (const literal of [
  "0.1",
  "2.35",
  "49.47",
  "1e-5",
  "1e15",
  "1e16",
  "1e17",
  "1.2345678901234567",
  "1.0/3",
  "9.2233720370002493e18",
]) {
  parity(`#1036 REAL rendering: ${literal}`, [], `SELECT CAST(${literal} AS TEXT) AS t, quote(${literal}) AS q`);
}
parity("SQL quote truncates text at the first NUL", [], "SELECT quote('a' || CAST(x'00' AS TEXT) || 'b') AS q");

for (const values of [
  ["2", "4"],
  ["2.0", "4"],
  ["'2.0'", "'4.0'"],
  ["'2e0'", "'4e0'"],
  ["'2abc'", "'4abc'"],
  ["9007199254740993", "1"],
  ["1.0", "9223372036854775807", "1"],
  ["9223372036854775807", "1", "1.0"],
  ["1e20", "1", "-1e20"],
  ["NULL", "NULL"],
]) {
  const from = values.map((value) => `SELECT ${value} AS x`).join(" UNION ALL ");
  parity(
    `#1036/#1058 aggregate types and precision: ${values.join(",")}`,
    [],
    `SELECT sum(x) AS s, typeof(sum(x)) AS st, avg(x) AS a, typeof(avg(x)) AS at, total(x) AS t, typeof(total(x)) AS tt FROM (${from})`,
  );
}
for (const values of [
  ["9223372036854775807", "1"],
  ["-9223372036854775808", "-1"],
  ["9223372036854775807", "1", "-1"],
]) {
  queryErrorParity(
    `#1058 sum overflow: ${values.join(",")}`,
    [],
    `SELECT sum(x) FROM (${values.map((value) => `SELECT ${value} AS x`).join(" UNION ALL ")})`,
  );
}
queryErrorParity(
  "#1058 abs of CAST minimum integer overflows",
  [],
  "SELECT abs(CAST('-9223372036854775808' AS INTEGER))",
);

for (const value of [
  "'9223372036854775807'",
  "'9223372036854775808'",
  "'-9223372036854775809'",
  "'9007199254740993'",
  "'123e9'",
  "'  -123abc'",
  "1e20",
  "-1e20",
  "1e999",
  "-1e999",
  "x'39323233333732303336383534373735383038'",
]) {
  parity(
    `#1059 CAST saturates and preserves integer precision: ${value}`,
    [],
    `SELECT CAST(CAST(${value} AS INTEGER) AS TEXT) AS v, typeof(CAST(${value} AS INTEGER)) AS t`,
  );
}
for (const expression of [
  "1 << 62",
  "1 << 63",
  "1 << 64",
  "1 << 1000000000",
  "-1 << 63",
  "-1 >> 63",
  "-1 >> 64",
  "1 << -1",
  "1 >> -63",
  "1 >> -64",
  "1 >> -9223372036854775808",
  "1e999 << 1",
  "1 << 1e999",
]) {
  parity(
    `#1060 signed 64-bit shift: ${expression}`,
    [],
    `SELECT CAST(${expression} AS TEXT) AS v, typeof(${expression}) AS t`,
  );
}

for (const sql of [
  "SELECT iif(1, 'yes') AS v, iif(NULL, 'no') AS n, if(0, 'no', 1, 'yes') AS a",
  "SELECT iif(0, 'a', 0, 'b') AS v, iif(0, 'a', 0, 'b', 'else') AS e",
  "SELECT iif('abc', 'no', 'yes') AS v, iif('1abc', 'yes', 'no') AS w",
  "SELECT iif(1, 'yes', json('invalid')) AS v, if(0, json('invalid'), 'yes') AS w",
  "SELECT iif(1, 'yes', json('invalid'), 'no') AS v",
  "SELECT iif(sum(x) = 3, 'yes', json('invalid')) AS v FROM (SELECT 1 AS x UNION ALL SELECT 2)",
  "SELECT iif(x, 'yes', json('invalid')) AS v FROM (SELECT 1 AS x)",
])
  parity(`#1053 lazy variadic conditional: ${sql}`, [], sql);
for (const sql of ["SELECT iif()", "SELECT iif(1)", "SELECT if(1)", "SELECT concat()"])
  queryErrorParity(`scalar arity: ${sql}`, [], sql);
parity(
  "#1055 concat skips NULL while || propagates it",
  [],
  "SELECT concat(NULL, NULL) AS empty, concat('a', NULL, 2.0) AS mixed, 'a' || NULL AS op, concat_ws(NULL,'a','b') AS sep",
);

for (const input of ["'hello'", "'a😀ébc'", "x'0001020304'"]) {
  for (const start of [-10, -5, -1, 0, 1, 5, 8]) {
    parity(
      `#1056 substring start ${start} of ${input}`,
      [],
      `SELECT substr(${input}, ${start}, 2) AS a, substring(${input}, ${start}, 7) AS b, substr(${input}, ${start}, -2) AS c, substr(${input}, ${start}) AS d`,
    );
  }
}
for (const sql of [
  "SELECT printf('%8.3s', 'abcdef') AS a, printf('%-8.3s', 'abcdef') AS b",
  "SELECT printf('%w', 'a\"b') AS a, printf('%.3w', 'a\"bc') AS b, printf('%w', NULL) AS c",
  "SELECT printf('%c', 65) AS a, printf('%.3c', '😀yz') AS b, printf('%c', NULL) AS c",
  "SELECT format('%,d', -1234567) AS a, printf('%d', '12abc') AS b, printf('%+06d', 12) AS c",
  "SELECT format('%d', 9223372036854775807) AS a, printf('%d', 1e20) AS b",
  "SELECT printf('%!.2s', '😀éabc') AS a, printf('%.3s', 'éabc') AS b",
])
  parity(`#1057 formatter: ${sql}`, [], sql);

for (const source of [
  "9007199254740993",
  "9223372036854775807",
  "-9223372036854775808",
  "9223372036854775808",
  "-9223372036854775809",
  "1.0",
  "1e2",
]) {
  parity(
    `#1045 JSON and JSONB numeric precision: ${source}`,
    [],
    `SELECT CAST(json_extract('${source}', '$') AS TEXT) AS t, typeof(json_extract('${source}', '$')) AS k, CAST(jsonb_extract(jsonb('${source}'), '$') AS TEXT) AS bt, typeof(jsonb_extract(jsonb('${source}'), '$')) AS bk, '${source}' ->> '$' AS arrow`,
  );
}
for (const source of [
  String.raw`[1.0, 1e2, "\u0041"]`,
  String.raw`{"\u0061":1.0,"a":2}`,
  `{"a":1,"a":2}`,
  String.raw`["a\/b","\u00e9"]`,
]) {
  parity(
    `#1046 preserves JSON spelling: ${source}`,
    [],
    `SELECT json('${source}') AS j, json(jsonb('${source}')) AS b, '${source}' -> '$' AS arrow`,
  );
}
parity(
  "#1046 duplicate lookup and mutation select the first key",
  [],
  `SELECT json_extract('{"a":1,"a":2}', '$.a') AS first, json_set('{"a":1,"a":2}', '$.a', 3) AS edited, json_remove('{"a":1,"a":2}', '$.a') AS removed`,
);

for (const date of [
  "2019-12-30",
  "2020-01-01",
  "2020-12-31",
  "2021-01-01",
  "2021-01-04",
  "2023-01-01",
  "2024-01-01",
  "2024-03-05",
]) {
  parity(`#1061 week boundaries ${date}`, [], `SELECT strftime('%U|%W|%V|%G|%g|%w|%u|%j', '${date}') AS v`);
}
for (const time of ["00:07:09", "01:07:09", "12:07:09", "14:07:09", "23:07:09"]) {
  parity(
    `#1061 clock formats ${time}`,
    [],
    `SELECT strftime('%e|%k|%l|%I|%p|%P|%F|%R|%T|%%', '2024-03-05 ${time}') AS v`,
  );
}
parity(
  "#1061 unsupported strftime format returns NULL",
  [],
  "SELECT strftime('%q','2024-01-01') AS a, strftime('%','2024-01-01') AS b",
);
for (const [a, b] of [
  ["2024-03-01", "2024-01-01"],
  ["2024-02-29", "2024-01-31"],
  ["2024-02-29", "2023-02-28"],
  ["2023-01-15", "2024-03-01"],
  ["2024-03-31", "2024-02-29"],
  ["2024-01-01 12:00:00.125", "2024-01-01 00:00:00.875"],
]) {
  for (const [left, right] of [
    [a, b],
    [b, a],
  ]) {
    parity(
      `#1062 calendar span ${left} - ${right}`,
      [],
      `SELECT timediff('${left}','${right}') AS span, datetime('${right}', timediff('${left}','${right}')) AS restored`,
    );
  }
}
for (const sql of [
  "SELECT date('2024-02-29','+1 year','floor') AS a, date('2024-02-29','+1 year','ceiling') AS b",
  "SELECT date('2024-03-31','-1 month','floor') AS a, date('2024-03-31','-1 month') AS b",
  "SELECT date('2024-01-31','+1 month','floor','+1 month') AS a",
  "SELECT datetime('0') AS a, date('2460000.5') AS b, date(' 2460000.5 ') AS c",
  "SELECT date('2024-01-01 ') AS a, date(' 2024-01-01') AS b, datetime('  2024-01-01  ') AS c",
  "SELECT unixepoch('2024-01-01 00:00:00.5','subsec') AS a, typeof(unixepoch('2024-01-01','subsec')) AS b, strftime('%s','2024-01-01 00:00:00.5','subsec') AS c",
  "SELECT typeof(julianday('2000-01-01 12:00:00')) AS t, datetime(5373484.5) AS invalid",
])
  parity(`#1063 date modifiers: ${sql}`, [], sql);

parity(
  "#1036 REAL text coercion stays consistent across expressions and scalars",
  [],
  "SELECT (1.0/3) || 'x' AS a, printf('%s',1.0/3) AS b, concat(1.0/3,'x') AS c",
);
parity(
  "#1036 group_concat retains REAL spelling",
  [],
  "SELECT group_concat(x) AS v FROM (SELECT 1.0 AS x UNION ALL SELECT 2.0)",
);
parity(
  "#1036 TEXT affinity retains REAL spelling",
  ["CREATE TABLE real_text(v TEXT)", "INSERT INTO real_text VALUES (1.0/3)"],
  "SELECT v FROM real_text",
);
parity(
  "#1045 JSON exact integers compare without double rounding",
  [],
  `SELECT json_extract('9007199254740993','$') > 9007199254740992.0 AS greater, json_extract('9007199254740993','$') = 9007199254740992.0 AS equal`,
);

parity(
  "#1045 JSON REAL extraction preserves subsequent SQL text conversion",
  [],
  `SELECT json_extract('0.3333333333333333','$') || 'x' AS a, printf('%s',json_extract('0.3333333333333333','$')) AS b, json_array(json_extract('0.3333333333333333','$')) AS j`,
);
