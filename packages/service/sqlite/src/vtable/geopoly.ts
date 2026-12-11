import type { ColumnDef } from "../ast/nodes.ts";
import { SqliteError, unsupported } from "../errors/index.ts";
import { decodeGeopoly, encodeGeopoly, geopolyInputIsError } from "../functions/geopoly.ts";
import { parse } from "../parser/index.ts";
import type { Rowid } from "../storage/row.ts";
import { applyAffinity, isSqlJsonText, isSqlReal, type SqlValue } from "../types/value.ts";

export interface GeopolyRow {
  rowid: Rowid;
  values: Map<string, SqlValue>;
}

/** Logical Geopoly storage. Spatial predicates use the same geometry functions as full scans. */
export class GeopolyVirtualTable {
  readonly kind = "geopoly" as const;
  readonly columns: string[];
  readonly columnDefinitions: ColumnDef[];
  readonly rows = new Map<string, GeopolyRow>();

  constructor(
    readonly name: string,
    readonly moduleArgs: string[],
    readonly originalSql: string | null = null,
  ) {
    const declaration = parse(`CREATE TABLE x(_shape${moduleArgs.length ? `,${moduleArgs.join(",")}` : ""})`)[0];
    if (declaration?.type !== "create_table") throw new SqliteError("invalid geopoly declaration");
    this.columnDefinitions = declaration.columns;
    this.columns = declaration.columns.map((column) => column.name);
    const names = new Set<string>();
    for (const name of this.columns) {
      if (names.has(name.toLowerCase())) throw new SqliteError(`duplicate column name: ${name}`);
      names.add(name.toLowerCase());
    }
  }

  scan(): GeopolyRow[] {
    return [...this.rows.values()];
  }

  insert(values: Map<string, SqlValue>, replace = false): Rowid {
    const shape = normalizeShape(values.get("_shape") ?? null);
    const explicit = rowidValue(values);
    const rowid = explicit === null ? this.nextRowid() : geopolyRowid(explicit);
    if (!replace && this.rows.has(String(rowid))) this.conflict();
    const stored = new Map(
      this.columns.map((column) => [column.toLowerCase(), values.get(column.toLowerCase()) ?? null]),
    );
    stored.set("_shape", shape);
    this.rows.set(String(rowid), { rowid, values: stored });
    return rowid;
  }

  update(rowid: Rowid, updates: Map<string, SqlValue>, replace = false): Rowid {
    const current = this.rows.get(String(rowid));
    if (!current) return rowid;
    const explicit = rowidValue(updates);
    const newRowid = explicit === null ? (hasRowid(updates) ? this.nextRowid() : rowid) : geopolyRowid(explicit);
    // SQLite's xUpdate receives an SQL NULL nochange marker for _shape. A changed
    // rowid consequently needs an explicit shape, just like the native module.
    if (newRowid !== rowid && !updates.has("_shape")) normalizeShape(null);
    const shape = updates.has("_shape") ? normalizeShape(updates.get("_shape") ?? null) : current.values.get("_shape")!;
    if (newRowid !== rowid && !replace && this.rows.has(String(newRowid))) this.conflict();
    const values = new Map(current.values);
    for (const column of this.columns) {
      const key = column.toLowerCase();
      if (updates.has(key)) values.set(key, updates.get(key)!);
    }
    values.set("_shape", shape);
    this.rows.delete(String(rowid));
    this.rows.set(String(newRowid), { rowid: newRowid, values });
    return newRowid;
  }

  delete(rowid: Rowid): void {
    this.rows.delete(String(rowid));
  }

  clone(): GeopolyVirtualTable {
    const copy = new GeopolyVirtualTable(this.name, this.moduleArgs, this.originalSql);
    for (const [key, row] of this.rows) {
      copy.rows.set(key, {
        rowid: row.rowid,
        values: new Map(
          [...row.values].map(([name, value]) => [name, value instanceof Uint8Array ? value.slice() : value]),
        ),
      });
    }
    return copy;
  }

  private conflict(): never {
    throw new SqliteError(`UNIQUE constraint failed: ${this.name}._shape`, "constraint_unique", "SQLITE_CONSTRAINT");
  }

  private nextRowid(): Rowid {
    let max = 0n;
    for (const row of this.rows.values()) if (BigInt(row.rowid) > max) max = BigInt(row.rowid);
    if (max === 9223372036854775807n) unsupported("Geopoly random rowid allocation after INT64_MAX");
    return canonicalRowid(max + 1n);
  }
}

function normalizeShape(value: SqlValue): SqlValue {
  const raw = isSqlJsonText(value) ? value.value : value;
  if (geopolyInputIsError(raw)) throw new SqliteError("_shape does not contain a valid polygon");
  const polygon = decodeGeopoly(raw);
  // Native xUpdate canonicalizes TEXT only; BLOB byte order remains observable.
  return typeof raw === "string" && polygon ? encodeGeopoly(polygon) : raw;
}

export function geopolyRowid(value: SqlValue): Rowid {
  const numeric = applyAffinity(value, "INTEGER");
  const raw = isSqlReal(numeric) ? numeric.value : numeric;
  if (typeof raw === "bigint" && raw >= -9223372036854775808n && raw <= 9223372036854775807n)
    return canonicalRowid(raw);
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= -(2 ** 63) && raw < 2 ** 63)
    return canonicalRowid(BigInt(raw));
  throw new SqliteError("datatype mismatch", "datatype_mismatch", "SQLITE_MISMATCH");
}

function canonicalRowid(value: bigint): Rowid {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
}

export function rowidValue(values: Map<string, SqlValue>): SqlValue {
  for (const name of ["rowid", "_rowid_", "oid"]) if (values.has(name)) return values.get(name)!;
  return null;
}

function hasRowid(values: Map<string, SqlValue>): boolean {
  return ["rowid", "_rowid_", "oid"].some((name) => values.has(name));
}
