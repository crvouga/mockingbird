import { parity, queryErrorParity } from "./helpers.ts";

parity(
  "#1071: i, x, lead(x, 1, -1) OVER (ORDER BY i) AS nxt, lag(x, 1, -1) OVER (ORDER BY i) AS prv FROM (SELECT 1...",
  [],
  "SELECT i, x, lead(x, 1, -1) OVER (ORDER BY i) AS nxt, lag(x, 1, -1) OVER (ORDER BY i) AS prv FROM (SELECT 1 AS i, 1 AS x UNION ALL SELECT 2, NULL UNION ALL SELECT 3, 3)",
);
parity("#1063: datetime('0') AS a", [], "SELECT datetime('0') AS a");
parity("#1063: date('2460000.5') AS b", [], "SELECT date('2460000.5') AS b");
parity(
  "#1063: date('2024-01-31', '+1 month', 'floor') AS c",
  [],
  "SELECT date('2024-01-31', '+1 month', 'floor') AS c",
);
parity(
  "#1063: unixepoch('2024-01-01 00:00:00.5', 'subsec') AS d",
  [],
  "SELECT unixepoch('2024-01-01 00:00:00.5', 'subsec') AS d",
);
parity("#1063: datetime('  2024-01-01  ') AS e", [], "SELECT datetime('  2024-01-01  ') AS e");
parity("#1060: (1 << 63) < 0 AS negative", [], "SELECT (1 << 63) < 0 AS negative");
parity("#1060: CAST(1 << 63 AS TEXT) AS a", [], "SELECT CAST(1 << 63 AS TEXT) AS a");
parity("#1060: CAST(1 << 64 AS TEXT) AS b", [], "SELECT CAST(1 << 64 AS TEXT) AS b");
parity("#1061: strftime('%W', '2024-03-05') AS W", [], "SELECT strftime('%W', '2024-03-05') AS W");
parity(
  "#1061: strftime('%U|%u|%V|%G|%g', '2024-03-05') AS week",
  [],
  "SELECT strftime('%U|%u|%V|%G|%g', '2024-03-05') AS week",
);
parity(
  "#1061: strftime('%e|%k|%l|%I|%p|%P', '2024-03-05 14:07:09') AS clock",
  [],
  "SELECT strftime('%e|%k|%l|%I|%p|%P', '2024-03-05 14:07:09') AS clock",
);
parity("#1062: timediff('2024-03-01', '2024-01-01') AS a", [], "SELECT timediff('2024-03-01', '2024-01-01') AS a");
parity(
  "#1062: timediff('2024-01-01 12:00:00', '2024-01-01 00:00:00') AS b",
  [],
  "SELECT timediff('2024-01-01 12:00:00', '2024-01-01 00:00:00') AS b",
);
parity("#1062: timediff('2023-01-15', '2024-03-01') AS c", [], "SELECT timediff('2023-01-15', '2024-03-01') AS c");
parity("#1059: typeof(9223372036854775808) AS t", [], "SELECT typeof(9223372036854775808) AS t");
parity("#1059: CAST(9223372036854775808 AS TEXT) AS c", [], "SELECT CAST(9223372036854775808 AS TEXT) AS c");
parity("#1059: CAST(CAST(1e20 AS INTEGER) AS TEXT) AS c", [], "SELECT CAST(CAST(1e20 AS INTEGER) AS TEXT) AS c");
parity(
  "#1059: CAST(CAST('9223372036854775808' AS INTEGER) AS TEXT) AS c",
  [],
  "SELECT CAST(CAST('9223372036854775808' AS INTEGER) AS TEXT) AS c",
);
queryErrorParity(
  "#1058: sum(x) AS s FROM (SELECT 9223372036854775807 AS x UNION ALL SELECT 1)",
  [],
  "SELECT sum(x) AS s FROM (SELECT 9223372036854775807 AS x UNION ALL SELECT 1)",
);
queryErrorParity("#1058: abs(-9223372036854775808) AS a", [], "SELECT abs(-9223372036854775808) AS a");
parity("#1055: concat('a', NULL, 'b') AS c", [], "SELECT concat('a', NULL, 'b') AS c");
parity("#1055: concat(NULL) AS c2", [], "SELECT concat(NULL) AS c2");
parity("#1055: concat_ws('-', 'a', NULL, 'b') AS ws", [], "SELECT concat_ws('-', 'a', NULL, 'b') AS ws");
parity("#1057: printf('%.3s', 'abcdef') AS a", [], "SELECT printf('%.3s', 'abcdef') AS a");
parity("#1057: printf('%d', '12abc') AS b", [], "SELECT printf('%d', '12abc') AS b");
parity("#1057: printf('%w', 'a\"b') AS c", [], "SELECT printf('%w', 'a\"b') AS c");
parity("#1057: printf('%c', 'xyz') AS d", [], "SELECT printf('%c', 'xyz') AS d");
parity("#1057: format('%,d', 1234567) AS e", [], "SELECT format('%,d', 1234567) AS e");
parity("#1056: substr('hello', 0, 2) AS a", [], "SELECT substr('hello', 0, 2) AS a");
parity("#1056: substr('hello', -10, 7) AS b", [], "SELECT substr('hello', -10, 7) AS b");
parity("#1056: substr('hello', 0) AS c", [], "SELECT substr('hello', 0) AS c");
parity("#1053: iif(0, 'a') AS two_args", [], "SELECT iif(0, 'a') AS two_args");
parity("#1053: iif(0, 'a', 1, 'b', 'c') AS pairs", [], "SELECT iif(0, 'a', 1, 'b', 'c') AS pairs");
parity("#1053: if(1, 'yes', 'no') AS alias", [], "SELECT if(1, 'yes', 'no') AS alias");
parity(
  "#1046: json_extract('{\"a\":1,\"a\":2}', '$.a') AS a",
  [],
  "SELECT json_extract('{\"a\":1,\"a\":2}', '$.a') AS a",
);
parity("#1046: json('[1.0, 1e2, \"\\u0041\"]') AS j", [], "SELECT json('[1.0, 1e2, \"\\u0041\"]') AS j");
parity(
  "#1045: CAST(json_extract('{\"id\":9007199254740993}', '$.id') AS TEXT) AS id",
  [],
  "SELECT CAST(json_extract('{\"id\":9007199254740993}', '$.id') AS TEXT) AS id",
);
parity(
  "#1045: CAST('{\"id\":9007199254740993}' ->> '$.id' AS TEXT) AS id",
  [],
  "SELECT CAST('{\"id\":9007199254740993}' ->> '$.id' AS TEXT) AS id",
);
parity(
  "#1045: typeof(json_extract('{\"id\":12345678901234567890}', '$.id')) AS t",
  [],
  "SELECT typeof(json_extract('{\"id\":12345678901234567890}', '$.id')) AS t",
);
parity(
  "#1040: b FROM u WHERE b = 'b' COLLATE NOCASE",
  ["CREATE TABLE u(b TEXT)", "INSERT INTO u VALUES ('B')"],
  "SELECT b FROM u WHERE b = 'b' COLLATE NOCASE",
);
parity(
  "#1040: b FROM u WHERE b COLLATE NOCASE = 'b'",
  ["CREATE TABLE u(b TEXT)", "INSERT INTO u VALUES ('B')"],
  "SELECT b FROM u WHERE b COLLATE NOCASE = 'b'",
);
parity(
  "#1040: x FROM (SELECT 'B' AS x) WHERE x = 'b' COLLATE NOCASE",
  ["CREATE TABLE u(b TEXT)", "INSERT INTO u VALUES ('B')"],
  "SELECT x FROM (SELECT 'B' AS x) WHERE x = 'b' COLLATE NOCASE",
);
parity(
  "#1036: typeof(1 + 1.0) AS sum_t, quote(2.0) AS q, typeof(x) AS sub_t FROM (SELECT 1.0 AS x)",
  [],
  "SELECT typeof(1 + 1.0) AS sum_t, quote(2.0) AS q, typeof(x) AS sub_t FROM (SELECT 1.0 AS x)",
);
parity("#1036: (x * 1.0) / 2 AS half FROM (SELECT 5 AS x)", [], "SELECT (x * 1.0) / 2 AS half FROM (SELECT 5 AS x)");
parity(
  "#1036: avg(x) / 2 AS a FROM (SELECT 2 AS x UNION ALL SELECT 4)",
  [],
  "SELECT avg(x) / 2 AS a FROM (SELECT 2 AS x UNION ALL SELECT 4)",
);
parity(
  "#1036: typeof(total(1)) AS total_t, typeof(round(2)) AS round_t, typeof(floor(2)) AS floor_t",
  [],
  "SELECT typeof(total(1)) AS total_t, typeof(round(2)) AS round_t, typeof(floor(2)) AS floor_t",
);
parity("#1036: CAST(1e15 AS TEXT) AS c", [], "SELECT CAST(1e15 AS TEXT) AS c");
