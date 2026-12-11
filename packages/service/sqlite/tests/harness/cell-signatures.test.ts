import { expect, test } from "bun:test";
import { InMemoryAdapter } from "../adapters/in-memory.ts";
import { RealSqliteAdapter } from "../adapters/real-sqlite.ts";
import { deepCompareResults } from "./normalize.ts";

test("#1085 every cell preserves INTEGER/REAL, 64-bit precision, duplicate columns and quote text", () => {
  for (const Adapter of [InMemoryAdapter, RealSqliteAdapter]) {
    const db = new Adapter();
    try {
      const result = db.query("SELECT 2 AS v, 2.0 AS v, 9007199254740993 AS large, X'00FF' AS b, NULL AS n");
      expect(result.cellSignatures).toEqual([
        [
          ["integer", "2"],
          ["real", "2.0"],
          ["integer", "9007199254740993"],
          ["blob", "X'00FF'"],
          ["null", "NULL"],
        ],
      ]);
      const corrupt = {
        ...result,
        cellSignatures: result.cellSignatures!.map((row) => row.map((cell) => [...cell] as [string, string])),
      };
      corrupt.cellSignatures[0]![1] = ["integer", "2"];
      expect(deepCompareResults(result, corrupt).equal).toBe(false);
      db.exec("CREATE TABLE t(v)");
      const returned = db.query("INSERT INTO t VALUES (2),(2.0),(9007199254740993) RETURNING v");
      expect(returned.cellSignatures).toEqual([
        [["integer", "2"]],
        [["real", "2.0"]],
        [["integer", "9007199254740993"]],
      ]);
      expect(db.query("SELECT count(*) AS n FROM t").rows).toEqual([{ n: 3 }]);
    } finally {
      db.close();
    }
  }
});
