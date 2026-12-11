import { Database as Oracle } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Database, Snapshot } from "../../src/index.ts";
import { parse } from "../../src/parser/index.ts";
import { parity, sequenceParity } from "./helpers.ts";

describe("reported parser and runtime regressions", () => {
  for (const sql of [
    "SELECT 0x10 + 1 AS v, 0xFF AS mask",
    "SELECT 0x1_0 AS separated, 0x00000000000000001 AS padded",
    "SELECT typeof(9223372036854775808) AS t, typeof(-9223372036854775808) AS minimum",
    "SELECT CAST(0xFFFFFFFFFFFFFFFF AS TEXT) AS negative, CAST(0x7FFFFFFFFFFFFFFF AS TEXT) AS maximum",
  ])
    parity(`#1038/#1059 ${sql}`, [], sql);

  for (const sql of ["SELEC 1", "SELECT 1 FROM", "SELECT count(*,1)", "SELECT 0x1FFFFFFFFFFFFFFFF"]) {
    test(`#1038/#1075 exact error: ${sql}`, () => {
      const oracle = new Oracle(":memory:");
      const memory = new Database();
      const message = (run: () => unknown) => {
        try {
          run();
        } catch (error) {
          return (error as Error).message;
        }
        throw new Error("expected an error");
      };
      try {
        expect(message(() => memory.query(sql))).toBe(message(() => oracle.query(sql).all()));
      } finally {
        oracle.close();
        memory.close();
      }
    });
  }

  sequenceParity(
    "#1050 short generated columns in CREATE and ALTER",
    [],
    [
      { sql: "CREATE TABLE g(a INT, b AS (a + 1), c INT AS (abs(a)) STORED)" },
      { sql: "ALTER TABLE g ADD COLUMN d INT AS (a * 2)" },
      { sql: "INSERT INTO g(a) VALUES (3), (-2)" },
      { sql: "SELECT * FROM g ORDER BY a", query: true },
    ],
  );

  test("#1048/#1049 parser retains row assignments and ordered conflict clauses", () => {
    const update = parse("UPDATE t SET (a,b) = (SELECT 3,4)")[0];
    expect(update?.type).toBe("update");
    if (update?.type === "update") expect(update.set[0]?.columns).toEqual(["a", "b"]);
    const insert = parse("INSERT INTO t SELECT 1 ON CONFLICT(a) DO NOTHING ON CONFLICT DO NOTHING")[0];
    expect(insert?.type).toBe("insert");
    if (insert?.type === "insert") expect(insert.upsert?.next?.action).toBe("nothing");
  });

  test("#1076 snapshot clocks can be reattached directly and after decoding", () => {
    const original = new Database({ now: new Date("2020-01-01T00:00:00Z") });
    original.exec("CREATE TABLE stamps(created TEXT DEFAULT CURRENT_TIMESTAMP)");
    const snapshot = original.snapshot();
    const now = (db: Database) => db.query("SELECT datetime('now') AS n")[0]?.n;
    try {
      for (const frozen of [snapshot, Snapshot.decode(snapshot.encode())]) {
        let instant = new Date("2030-05-05T00:00:00Z");
        const moving = frozen.openWithClock(() => instant);
        const supplied = frozen.open({ now: instant });
        const preserved = frozen.open();
        try {
          expect(now(moving)).toBe("2030-05-05 00:00:00");
          instant = new Date("2031-06-06T01:02:03Z");
          expect(now(moving)).toBe("2031-06-06 01:02:03");
          moving.exec("INSERT INTO stamps DEFAULT VALUES");
          expect(moving.query("SELECT * FROM stamps")).toEqual([{ created: "2031-06-06 01:02:03" }]);
          expect(now(supplied)).toBe("2030-05-05 00:00:00");
          expect(now(preserved)).toBe("2020-01-01 00:00:00");
        } finally {
          moving.close();
          supplied.close();
          preserved.close();
        }
      }
    } finally {
      original.close();
    }
  });

  test("#1077 safe integer number seeds preserve all 53 bits", () => {
    const seeds = [0, 2, 2 ** 32, 2 ** 40, 2 ** 32 + 2, Number.MAX_SAFE_INTEGER, -1, -(2 ** 40)];
    const first = (seed: number | bigint) => {
      const db = new Database({ seed });
      try {
        return db.query("SELECT random() AS r")[0]?.r;
      } finally {
        db.close();
      }
    };
    expect(new Set(seeds.map(first)).size).toBe(seeds.length);
    for (const seed of seeds) expect(first(seed)).toBe(first(BigInt(seed)));
  });

  test("#1065/#1079 encoded snapshots retain temporary catalog and connection pragmas", () => {
    const db = new Database();
    db.exec(
      "PRAGMA temp_store=2; PRAGMA busy_timeout=250; PRAGMA recursive_triggers=ON; CREATE TEMP TABLE temporary_data(a)",
    );
    const copy = Snapshot.decode(db.snapshot().encode()).open();
    try {
      expect(copy.query("SELECT name FROM sqlite_temp_master")).toEqual([{ name: "temporary_data" }]);
      expect(copy.query("SELECT name FROM sqlite_master")).toEqual([]);
      expect(copy.query("PRAGMA temp_store")).toEqual([{ temp_store: 2 }]);
      expect(copy.query("PRAGMA busy_timeout")).toEqual([{ timeout: 250 }]);
      expect(copy.query("PRAGMA recursive_triggers")).toEqual([{ recursive_triggers: 1 }]);
    } finally {
      db.close();
      copy.close();
    }
  });
});
