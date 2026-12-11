import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { expectParity } from "../harness/assert.ts";
import type { ContractDb } from "../harness/types.ts";
import { fuzzAssertConfig } from "./config.ts";
import { withDatabases } from "./helpers.ts";

function inspect(memory: ContractDb, sqlite: ContractDb): void {
  const query = (sql: string) => {
    const a = memory.query(sql);
    const b = sqlite.query(sql);
    expect(a.ok, `${sql}: ${a.error?.message}`).toBe(true);
    expect(b.ok, `${sql}: ${b.error?.message}`).toBe(true);
    expectParity(a, b, { messageTier: "A", ignoreWriteCounters: true });
    return b;
  };
  const schema = query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name");
  for (const row of schema.rows) {
    const name = String(row.name).replaceAll("'", "''");
    if (row.type === "table" || row.type === "view") {
      query(`SELECT * FROM pragma_table_info('${name}')`);
      query(`SELECT * FROM pragma_index_list('${name}')`);
      query(`SELECT * FROM pragma_foreign_key_list('${name}')`);
      if (row.type === "view") query(`SELECT * FROM "${String(row.name).replaceAll('"', '""')}" ORDER BY 1`);
    } else if (row.type === "index") query(`SELECT * FROM pragma_index_xinfo('${name}')`);
  }
}

test("#1085 seeded DDL sequences introspect every catalog object after every operation", () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 12, maxLength: 30 }), (actions) => {
      withDatabases((memory, sqlite) => {
        let present = false;
        let column = "value";
        let extra = false;
        let index = false;
        let view = false;
        let trigger = false;
        for (const action of actions) {
          let sql: string;
          if (!present) {
            sql = "CREATE TABLE t(id INTEGER PRIMARY KEY, value INT DEFAULT -1, parent INT REFERENCES t(id))";
            present = true;
            column = "value";
            extra = false;
            index = false;
            view = false;
            trigger = false;
          } else if (action === 0) {
            // DROP dependent views explicitly so every view probe remains valid.
            sql = view ? "DROP VIEW v" : "DROP TABLE t";
            if (view) view = false;
            else present = false;
          } else if (action === 1) {
            const next = column === "value" ? "renamed" : "value";
            sql = `ALTER TABLE t RENAME COLUMN ${column} TO ${next}`;
            column = next;
          } else if (action === 2) {
            sql = extra ? "ALTER TABLE t DROP COLUMN extra" : "ALTER TABLE t ADD COLUMN extra TEXT DEFAULT 'new'";
            extra = !extra;
          } else if (action <= 4) {
            sql = index ? "DROP INDEX idx" : `CREATE INDEX idx ON t(${column},id)`;
            index = !index;
          } else if (action <= 6) {
            sql = view ? "DROP VIEW v" : `CREATE VIEW v AS SELECT id,${column} FROM t`;
            view = !view;
          } else if (action <= 8) {
            sql = trigger
              ? "DROP TRIGGER tr"
              : `CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET ${column}=${column}+1 WHERE id=NEW.id; END`;
            trigger = !trigger;
          } else {
            sql = `INSERT INTO t(${column}) VALUES (${action})`;
          }
          const a = memory.exec(sql);
          const b = sqlite.exec(sql);
          expect(a.ok, `${sql}: ${a.error?.message}`).toBe(true);
          expect(b.ok, `${sql}: ${b.error?.message}`).toBe(true);
          expectParity(a, b, { messageTier: "A", ignoreWriteCounters: true });
          inspect(memory, sqlite);
        }
      });
    }),
    fuzzAssertConfig(20),
  );
});
