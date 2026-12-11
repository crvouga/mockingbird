import { sequenceParity } from "../contract/helpers.ts";
// PGlite does not implement ICU secondary-strength equality; this contract uses native PG18.
sequenceParity(
  "nondeterministic ICU comparison and uniqueness",
  [
    "CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)",
    "CREATE TABLE names (name text COLLATE ci UNIQUE)",
  ],
  [
    { sql: "SELECT 'A' = 'a' COLLATE ci AS same", query: true },
    { sql: "INSERT INTO names VALUES ('A')" },
    { sql: "INSERT INTO names VALUES ('a')" },
    { sql: "SELECT * FROM names", query: true },
  ],
);
