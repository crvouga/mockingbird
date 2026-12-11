import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Database, Snapshot } from "../../src/index.ts";
import { expectParity } from "../harness/assert.ts";
import { withDatabases } from "./helpers.ts";

interface Regression {
  issue: number;
  seed: number;
  api?: "snapshot-clock" | "number-seed";
  steps?: Array<{ sql: string; ok: boolean }>;
}

const root = join(import.meta.dir, "../corpus/reported");
for (const name of readdirSync(root)
  .filter((name) => name.endsWith(".json"))
  .sort()) {
  const regression = JSON.parse(readFileSync(join(root, name), "utf8")) as Regression;
  test(`reported corpus #${regression.issue}, seed=${regression.seed}`, () => {
    if (regression.api === "snapshot-clock") {
      const db = new Database({ now: new Date("2020-01-01Z") });
      const copy = Snapshot.decode(db.snapshot().encode()).openWithClock(new Date("2030-05-05Z"));
      try {
        expect(copy.query("SELECT date('now') AS d")).toEqual([{ d: "2030-05-05" }]);
      } finally {
        db.close();
        copy.close();
      }
      return;
    }
    if (regression.api === "number-seed") {
      const a = new Database({ seed: 2 ** 40 });
      const b = new Database({ seed: 2n ** 40n });
      try {
        expect(a.query("SELECT random() AS r")).toEqual(b.query("SELECT random() AS r"));
      } finally {
        a.close();
        b.close();
      }
      return;
    }
    withDatabases((memory, sqlite) => {
      for (const step of regression.steps ?? []) {
        const a = memory.query(step.sql);
        const b = sqlite.query(step.sql);
        expect(b.ok, step.sql).toBe(step.ok);
        expect(a.ok, `${step.sql}: ${a.error?.message}`).toBe(step.ok);
        expectParity(a, b, { ignoreWriteCounters: true, messageTier: "A" });
      }
    });
  });
}
