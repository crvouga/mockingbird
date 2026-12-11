import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { PGlite } from "@electric-sql/pglite";
import { fuzzystrmatch } from "@electric-sql/pglite/contrib/fuzzystrmatch";
import { pg_stat_statements } from "@electric-sql/pglite/contrib/pg_stat_statements";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { vector } from "@electric-sql/pglite-pgvector";
import { categoryFromSqlstate } from "../harness/classify.ts";
import { normalizeErrorMessage } from "../harness/normalize.ts";
import { applyTxnSql, failResult, okResult } from "../harness/session.ts";
import type { CellValue, ContractDb, ContractStatement, QueryResult, SqlValue } from "../harness/types.ts";

/**
 * Real-Postgres oracle backed by PGlite (Postgres 18.x compiled to WASM,
 * in-process). Results are captured as raw server text via identity parsers
 * for every pg_type OID, so comparison happens on canonical Postgres output.
 *
 * A single PGlite instance is shared across tests (instances are expensive);
 * `PgliteAdapter` resets it to a pristine state on construction.
 */

/**
 * The oracle comes in two builds. `default` is shared by the whole suite. `stat-statements` is the
 * same server started with `pg_stat_statements` in shared_preload_libraries, which PGlite applies
 * by skipping postgresql.conf (its text search default becomes `simple`, `pg_settings` gains the
 * extension's settings), so only the files that test the extension use it.
 */
export type OracleVariant = "default" | "stat-statements";

type SharedOracle = { db: PGlite; parsers: Record<number, (x: string) => string> };
const shared: Record<OracleVariant, Promise<SharedOracle> | null> = { default: null, "stat-statements": null };

/**
 * PGlite leaks WASM stack for every statement that raises an error: after roughly 1850 of them in one
 * instance, statements that check the stack depth fail with `54001 stack depth limit exceeded`. The
 * suite raises thousands, so the shared instance is replaced well before that.
 */
const ERRORS_PER_INSTANCE = 800;
const errorsRaised: Record<OracleVariant, number> = { default: 0, "stat-statements": 0 };

async function getShared(variant: OracleVariant, raised: () => number): Promise<SharedOracle> {
  const current = shared[variant];
  if (current && raised() >= ERRORS_PER_INSTANCE) {
    shared[variant] = null;
    errorsRaised[variant] = 0;
    void current.then(({ db }) => db.close()).catch(() => {});
  }
  if (!shared[variant]) {
    shared[variant] = (async () => {
      // These extensions are available but not installed; tests that need one run CREATE EXTENSION.
      const db = new PGlite({
        extensions:
          variant === "stat-statements"
            ? { pg_stat_statements }
            : { btree_gist, fuzzystrmatch, pgcrypto, pg_trgm, uuid_ossp, vector },
      });
      await db.waitReady;
      // PGlite's WASM boot leaks process.exitCode = 99 (electric-sql/pglite#975);
      // clear it so a green `bun test` run exits 0. Bun ignores `= undefined`.
      process.exitCode = 0;
      const res = await db.query<{ oid: number }>("SELECT oid FROM pg_type");
      const parsers: Record<number, (x: string) => string> = {};
      for (const row of res.rows) parsers[Number(row.oid)] = (x) => x;
      return { db, parsers };
    })();
  }
  return shared[variant]!;
}

/** Drop all user objects and reset session state. */
async function resetOracle(db: PGlite): Promise<void> {
  try {
    await db.query("ROLLBACK");
  } catch {
    // not in a transaction
  }
  // Reset session defaults before beginning the multi-statement cleanup: a previous
  // SET SESSION CHARACTERISTICS READ ONLY also applies to cleanup transactions.
  await db.query("RESET ALL");
  await db.exec(`
    RESET ROLE;
    CLOSE ALL;
    -- temporary objects live in pg_temp, which the schema sweep below skips
    DISCARD TEMP;
    DO $$
    DECLARE e text;
    BEGIN
      FOR e IN SELECT evtname FROM pg_event_trigger LOOP
        EXECUTE format('DROP EVENT TRIGGER %I', e);
      END LOOP;
    END $$;
    DO $$
    DECLARE s text;
    BEGIN
      FOR s IN
        SELECT nspname FROM pg_namespace
        WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND nspname NOT LIKE 'pg_temp%'
          AND nspname NOT LIKE 'pg_toast_temp%'
      LOOP
        EXECUTE format('DROP SCHEMA %I CASCADE', s);
      END LOOP;
    END $$;
    CREATE SCHEMA public;
    -- a stock public schema lets every role look up its objects (USAGE to PUBLIC)
    GRANT USAGE ON SCHEMA public TO PUBLIC;
    DO $$
    DECLARE r text;
    BEGIN
      FOR r IN SELECT rolname FROM pg_roles WHERE oid >= 16384 AND rolname <> session_user LOOP
        EXECUTE format('DROP OWNED BY %I CASCADE', r);
        EXECUTE format('DROP ROLE %I', r);
      END LOOP;
    END $$;
    DEALLOCATE ALL;
    RESET ALL;
    SET TIME ZONE 'UTC';
    SET datestyle TO 'ISO, MDY';
    SET intervalstyle TO 'postgres';
    SET extra_float_digits TO 1;
  `);
}

function toCell(value: unknown): CellValue {
  if (value === null || value === undefined) return null;
  return String(value);
}

interface PgliteError {
  code?: string;
  message?: string;
}

export class PgliteAdapter implements ContractDb {
  private ready: Promise<SharedOracle>;
  private inTxn = false;
  private closed = false;

  constructor(private readonly variant: OracleVariant = "default") {
    this.ready = getShared(variant, () => errorsRaised[variant]).then(async (s) => {
      await resetOracle(s.db);
      return s;
    });
  }

  async exec(sql: string, params?: SqlValue[]): Promise<QueryResult> {
    return this.runSql(sql, params, false);
  }

  async query(sql: string, params?: SqlValue[]): Promise<QueryResult> {
    return this.runSql(sql, params, true);
  }

  prepare(sql: string): ContractStatement {
    return {
      run: (...params: SqlValue[]) => this.runSql(sql, params, false),
      all: (...params: SqlValue[]) => this.runSql(sql, params, true),
      get: async (...params: SqlValue[]) => {
        const res = await this.runSql(sql, params, true);
        if (!res.ok) return res;
        return { ...res, rows: res.rows.slice(0, 1), values: res.values.slice(0, 1) };
      },
    };
  }

  snapshot(): Uint8Array {
    throw new Error("PGlite oracle does not participate in snapshot tests");
  }

  restore(_bytes: Uint8Array): void {
    throw new Error("PGlite oracle does not participate in snapshot tests");
  }

  async close(): Promise<void> {
    // shared instance stays alive; roll back any open transaction
    if (this.closed) return;
    this.closed = true;
    const { db } = await this.ready;
    if (this.inTxn) {
      try {
        await db.query("ROLLBACK");
      } catch {
        // already aborted
      }
      this.inTxn = false;
    }
  }

  inTransaction(): boolean {
    return this.inTxn;
  }

  private async runSql(sql: string, params: SqlValue[] | undefined, _isQuery: boolean): Promise<QueryResult> {
    const { db, parsers } = await this.ready;
    try {
      if (!params || params.length === 0) {
        // Read CommandComplete directly. PGlite's high-level affectedRows discards SELECT n
        // for CREATE TABLE AS / CREATE MATERIALIZED VIEW, which hid DDL count divergences.
        const text = new TextEncoder().encode(`${sql}\0`);
        const packet = new Uint8Array(5 + text.length);
        packet[0] = 81;
        new DataView(packet.buffer).setInt32(1, text.length + 4);
        packet.set(text, 5);
        const { messages } = await db.execProtocol(packet);
        let columns: string[] = [];
        let values: CellValue[][] = [];
        let lastColumns: string[] = [];
        let lastValues: CellValue[][] = [];
        let command: string | undefined;
        let changes = 0;
        for (const message of messages) {
          if (message.name === "rowDescription") {
            columns = (message as unknown as { fields: Array<{ name: string }> }).fields.map((field) => field.name);
            values = [];
          } else if (message.name === "dataRow") {
            values.push((message as unknown as { fields: Array<string | null> }).fields);
          } else if (message.name === "commandComplete") {
            const tag = (message as unknown as { text: string }).text;
            lastColumns = columns;
            lastValues = values;
            columns = [];
            values = [];
            command = tag.split(/\s+/)[0];
            changes = /\s(\d+)$/.test(tag) ? Number(/\s(\d+)$/.exec(tag)![1]) : 0;
          }
        }
        this.inTxn = applyTxnSqlScript(sql, this.inTxn);
        return okResult(lastColumns, lastValues, changes, command, this.inTxn);
      }
      const res = await db.query(sql, toParams(params), { parsers, rowMode: "array" } as Parameters<
        PGlite["query"]
      >[2]);
      this.inTxn = applyTxnSql(sql, this.inTxn);
      const columns = res.fields.map((f) => f.name);
      const values = (res.rows as unknown as unknown[][]).map((row) => row.map(toCell));
      return okResult(columns, values, res.affectedRows ?? 0, res.command, this.inTxn);
    } catch (error) {
      errorsRaised[this.variant]++;
      const e = error as PgliteError;
      const message = normalizeErrorMessage(e.message ?? String(error));
      const sqlstate = typeof e.code === "string" && e.code.length === 5 ? e.code : undefined;
      // a failed statement aborts an open oracle transaction only logically; state tracked as-is
      return failResult(
        {
          category: categoryFromSqlstate(sqlstate),
          message,
          ...(sqlstate ? { sqlstate } : {}),
        },
        this.inTxn,
        "step",
      );
    }
  }
}

function toParams(params: SqlValue[]): unknown[] {
  return params.map((p) => (typeof p === "bigint" ? p.toString() : p));
}

function applyTxnSqlScript(sql: string, inTxn: boolean): boolean {
  let txn = inTxn;
  for (const stmt of sql.split(";")) {
    if (stmt.trim().length > 0) txn = applyTxnSql(stmt, txn);
  }
  return txn;
}
