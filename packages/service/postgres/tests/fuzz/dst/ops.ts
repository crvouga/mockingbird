import * as fc from "fast-check";
import { intArb, realArb, textArb } from "../config.ts";
import { sqlLiteral } from "../helpers.ts";

export type SchemaKind =
  | "default"
  | "simple"
  | "with_view"
  | "with_matview"
  | "with_sequence"
  | "multi_schema"
  | "with_jsonb"
  | "with_numeric"
  | "with_array";

export const DEFAULT_SCHEMA = "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, c float8)";
export const SIMPLE_SCHEMA = "CREATE TABLE t (id int PRIMARY KEY, a int, b text)";

export function schemaFor(kind: SchemaKind): string {
  if (kind === "simple") return SIMPLE_SCHEMA;
  if (kind === "with_view") {
    return (
      "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, c float8); " + "CREATE VIEW t_view AS SELECT id, a FROM t"
    );
  }
  if (kind === "with_matview") {
    return (
      "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, c float8); " +
      "CREATE MATERIALIZED VIEW t_mv AS SELECT id, a FROM t"
    );
  }
  if (kind === "with_sequence") {
    return "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, c float8)";
  }
  if (kind === "multi_schema") {
    return (
      "CREATE SCHEMA other; " +
      "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, c float8); " +
      "CREATE TABLE other.t (id int PRIMARY KEY, a int)"
    );
  }
  if (kind === "with_jsonb") {
    return "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, j jsonb)";
  }
  if (kind === "with_numeric") {
    return "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, n numeric)";
  }
  if (kind === "with_array") {
    return "CREATE TABLE t (id serial PRIMARY KEY, a int, b text, arr int[])";
  }
  return DEFAULT_SCHEMA;
}

/** Stateful DST vocabulary, including transaction failures, repeated rollback, multi-row DML and prepared SQL. */
export type StatefulOp =
  | { kind: "insert_many"; a: number | null; b: string | null }
  | { kind: "update_many" }
  | { kind: "fail" }
  | { kind: "prepare_sql" }
  | { kind: "execute_sql" }
  | { kind: "insert"; a: number | null; b: string | null; c: number | null }
  | { kind: "update"; pick: number; a: number | null; b: string | null; c: number | null }
  | { kind: "delete"; pick: number }
  | { kind: "select_scan" }
  | { kind: "select_agg" }
  | { kind: "begin" }
  | { kind: "commit" }
  | { kind: "rollback" }
  | { kind: "savepoint" }
  | { kind: "rollback_to" }
  | { kind: "release" }
  | { kind: "upsert"; a: number | null; b: string | null; c: number | null; mode: "nothing" | "update" }
  | { kind: "returning_insert"; a: number | null; b: string | null; c: number | null }
  | { kind: "returning_update"; pick: number }
  | { kind: "update_from"; pick: number }
  | { kind: "delete_using"; pick: number }
  | { kind: "checkpoint" };

/** Mixed vocabulary: stateful ops plus transactional DDL. */
export type MixedOp =
  | StatefulOp
  | { kind: "add_column"; def: string }
  | { kind: "create_index" }
  | { kind: "drop_index" }
  | { kind: "create_view" }
  | { kind: "drop_view" }
  | { kind: "create_matview" }
  | { kind: "refresh_matview" }
  | { kind: "create_partial_index" }
  | { kind: "upsert"; a: number | null; b: string | null; c: number | null; mode: "nothing" | "update" }
  | { kind: "returning_insert"; a: number | null; b: string | null; c: number | null }
  | { kind: "returning_update"; pick: number }
  | { kind: "update_from"; pick: number }
  | { kind: "delete_using"; pick: number };

type SchemaShape = Pick<SimState, "hasNote" | "hasIndex" | "hasPartialIndex" | "hasView" | "hasMatView">;
const shape = (state: SimState): SchemaShape => ({
  hasNote: state.hasNote,
  hasIndex: state.hasIndex,
  hasPartialIndex: state.hasPartialIndex,
  hasView: state.hasView,
  hasMatView: state.hasMatView,
});

interface SavepointFrame {
  shape: SchemaShape;
  name: string;
  /** Visible row ids at SAVEPOINT time; restored on ROLLBACK TO. */
  ids: number[];
}

export interface SimState {
  schemaKind: SchemaKind;
  /** Monotonic id source — never rolled back, so ids never collide. */
  nextId: number;
  /** Currently visible row ids, ascending. */
  liveIds: number[];
  inTxn: boolean;
  failed: boolean;
  preparedSql: boolean;
  txnShape: SchemaShape | null;
  /** Visible row ids at BEGIN time; restored on full ROLLBACK. */
  txnIds: number[] | null;
  /** Open savepoints, innermost last. ROLLBACK TO preserves its target. */
  savepoints: SavepointFrame[];
  /** Monotonic savepoint name counter — names are never reused within a run. */
  nextSavepoint: number;
  hasNote: boolean;
  hasIndex: boolean;
  hasPartialIndex: boolean;
  hasView: boolean;
  hasMatView: boolean;
  hasSequence: boolean;
  /** Applied SQL statements (checkpoint context / repro emission). */
  sqlLog: string[];
  /** SELECT probes executed during the sequence (for snapshot checkpoint verification). */
  probeQueries: string[];
}

export function initialSimState(schemaKind: SchemaKind = "default"): SimState {
  return {
    schemaKind,
    nextId: 1,
    liveIds: [],
    inTxn: false,
    failed: false,
    preparedSql: false,
    txnShape: null,
    txnIds: null,
    savepoints: [],
    nextSavepoint: 1,
    hasNote: false,
    hasIndex: false,
    hasPartialIndex: false,
    hasView: schemaKind === "with_view",
    hasMatView: schemaKind === "with_matview",
    hasSequence: schemaKind === "with_sequence" || schemaKind === "default",
    sqlLog: [],
    probeQueries: [],
  };
}

/** No known-divergence exclusions: command tags and affected rows are compared too. */
export const OUTCOME_KINDS = new Set<MixedOp["kind"]>();

export const READ_ONLY_QUERY_KINDS = new Set<MixedOp["kind"]>(["select_scan", "select_agg"]);

/** Ops executed via query() rather than exec(); includes mutating RETURNING statements. */
export const QUERY_KINDS = new Set<MixedOp["kind"]>([
  "select_scan",
  "select_agg",
  "returning_insert",
  "returning_update",
]);

function scanColumns(state: SimState): string[] {
  const cols = ["id", "a", "b"];
  if (state.schemaKind === "default") cols.push("c");
  if (state.hasNote) cols.push("note");
  return cols;
}

function pickId(state: SimState, pick: number): number | null {
  if (state.liveIds.length === 0) return null;
  return state.liveIds[pick % state.liveIds.length] ?? null;
}

export interface ResolvedOp {
  sql: string;
  isQuery: boolean;
  /** Emit BEGIN before this statement (SAVEPOINT outside a transaction). */
  beginFirst?: boolean;
}

/** Resolve op to SQL + simulated side effects, or null to skip. */
export function resolveOp(op: MixedOp, state: SimState): ResolvedOp | null {
  if (state.failed && !["rollback", "rollback_to", "commit"].includes(op.kind))
    return { sql: "SELECT 1", isQuery: true };
  if (op.kind === "fail") {
    if (state.inTxn) state.failed = true;
    return { sql: "SELECT 1 / 0", isQuery: true };
  }
  if (op.kind === "prepare_sql") {
    if (state.preparedSql) return null;
    state.preparedSql = true;
    return { sql: "PREPARE dst_probe AS SELECT count(*) AS n FROM t", isQuery: false };
  }
  if (op.kind === "execute_sql") return state.preparedSql ? { sql: "EXECUTE dst_probe", isQuery: true } : null;
  if (op.kind === "insert_many") {
    const ids = [state.nextId++, state.nextId++, state.nextId++];
    state.liveIds.push(...ids);
    return {
      sql: `INSERT INTO t (id,a,b) VALUES ${ids.map((id) => `(${id},${sqlLiteral(op.a)},${sqlLiteral(op.b)})`).join(",")}`,
      isQuery: false,
    };
  }
  if (op.kind === "update_many") return { sql: "UPDATE t SET a=a+1 WHERE id % 2 = 0", isQuery: false };
  if (op.kind === "insert") {
    const id = state.nextId++;
    state.liveIds.push(id);
    if (state.schemaKind === "with_jsonb") {
      const doc = JSON.stringify({ a: op.a, b: op.b });
      return {
        sql: `INSERT INTO t (id, a, b, j) VALUES (${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${sqlLiteral(doc)}::jsonb)`,
        isQuery: false,
      };
    }
    if (state.schemaKind === "with_numeric") {
      return {
        sql: `INSERT INTO t (id, a, b, n) VALUES (${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${sqlLiteral(op.a)}::numeric)`,
        isQuery: false,
      };
    }
    if (state.schemaKind === "with_array") {
      const arr = op.a === null ? "NULL" : `ARRAY[${sqlLiteral(op.a)}]`;
      return {
        sql: `INSERT INTO t (id, a, b, arr) VALUES (${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${arr})`,
        isQuery: false,
      };
    }
    if (state.schemaKind === "default") {
      return {
        sql: `INSERT INTO t (id, a, b, c) VALUES (${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${sqlLiteral(op.c)})`,
        isQuery: false,
      };
    }
    return {
      sql: `INSERT INTO t (id, a, b) VALUES (${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)})`,
      isQuery: false,
    };
  }
  if (op.kind === "update") {
    const id = pickId(state, op.pick);
    if (id === null) return null;
    const setC = state.schemaKind === "default" ? `, c = ${sqlLiteral(op.c)}` : "";
    return {
      sql: `UPDATE t SET a = ${sqlLiteral(op.a)}, b = ${sqlLiteral(op.b)}${setC} WHERE id = ${id}`,
      isQuery: false,
    };
  }
  if (op.kind === "delete") {
    const id = pickId(state, op.pick);
    if (id === null) return null;
    state.liveIds = state.liveIds.filter((x) => x !== id);
    return { sql: `DELETE FROM t WHERE id = ${id}`, isQuery: false };
  }
  if (op.kind === "select_scan") {
    // id leads the ORDER BY, so the ordering is total regardless of text collation.
    const cols = scanColumns(state).join(", ");
    return { sql: `SELECT ${cols} FROM t ORDER BY ${cols}`, isQuery: true };
  }
  if (op.kind === "select_agg") {
    const cAggs = state.schemaKind === "default" ? ", min(c) AS mnc, max(c) AS mxc" : "";
    return {
      sql: `SELECT count(*) AS n, count(a) AS ca, sum(a) AS sa, min(a) AS mna, max(a) AS mxa${cAggs} FROM t`,
      isQuery: true,
    };
  }
  if (op.kind === "begin") {
    if (state.inTxn) return null;
    state.inTxn = true;
    state.txnIds = [...state.liveIds];
    state.txnShape = shape(state);
    return { sql: "BEGIN", isQuery: false };
  }
  if (op.kind === "commit") {
    if (!state.inTxn) return null;
    if (state.failed) {
      state.liveIds = state.txnIds ?? [];
      if (state.txnShape) Object.assign(state, state.txnShape);
    }
    state.failed = false;
    state.txnShape = null;
    state.inTxn = false;
    state.txnIds = null;
    state.savepoints = [];
    return { sql: "COMMIT", isQuery: false };
  }
  if (op.kind === "rollback") {
    if (!state.inTxn) return null;
    state.liveIds = state.txnIds ?? [];
    if (state.txnShape) Object.assign(state, state.txnShape);
    state.txnShape = null;
    state.failed = false;
    state.inTxn = false;
    state.txnIds = null;
    state.savepoints = [];
    return { sql: "ROLLBACK", isQuery: false };
  }
  if (op.kind === "savepoint") {
    const beginFirst = !state.inTxn;
    if (beginFirst) {
      state.inTxn = true;
      state.txnIds = [...state.liveIds];
      state.txnShape = shape(state);
    }
    const name = `sp${state.nextSavepoint++}`;
    state.savepoints.push({ name, ids: [...state.liveIds], shape: shape(state) });
    return { sql: `SAVEPOINT ${name}`, isQuery: false, beginFirst };
  }
  if (op.kind === "rollback_to") {
    const frame = state.savepoints.at(-1);
    if (!frame) return null;
    state.liveIds = [...frame.ids];
    Object.assign(state, frame.shape);
    state.failed = false;
    return { sql: `ROLLBACK TO ${frame.name}`, isQuery: false };
  }
  if (op.kind === "release") {
    const frame = state.savepoints.pop();
    if (!frame) return null;
    return { sql: `RELEASE ${frame.name}`, isQuery: false };
  }
  if (op.kind === "add_column") {
    if (state.hasNote) return null;
    state.hasNote = true;
    return { sql: `ALTER TABLE t ADD COLUMN note text DEFAULT ${sqlLiteral(op.def)}`, isQuery: false };
  }
  if (op.kind === "create_index") {
    if (state.hasIndex) return null;
    state.hasIndex = true;
    return { sql: "CREATE INDEX t_a_idx ON t (a)", isQuery: false };
  }
  if (op.kind === "drop_index") {
    if (!state.hasIndex) return null;
    state.hasIndex = false;
    return { sql: "DROP INDEX t_a_idx", isQuery: false };
  }
  if (op.kind === "create_view") {
    if (state.hasView || state.schemaKind === "multi_schema") return null;
    state.hasView = true;
    return { sql: "CREATE VIEW t_view AS SELECT id, a FROM t", isQuery: false };
  }
  if (op.kind === "drop_view") {
    if (!state.hasView) return null;
    state.hasView = false;
    return { sql: "DROP VIEW t_view", isQuery: false };
  }
  if (op.kind === "create_matview") {
    if (state.hasMatView || state.schemaKind === "multi_schema") return null;
    state.hasMatView = true;
    return { sql: "CREATE MATERIALIZED VIEW t_mv AS SELECT id, a FROM t", isQuery: false };
  }
  if (op.kind === "refresh_matview") {
    if (!state.hasMatView) return null;
    return { sql: "REFRESH MATERIALIZED VIEW t_mv", isQuery: false };
  }
  if (op.kind === "create_partial_index") {
    if (state.hasPartialIndex || state.schemaKind === "multi_schema") return null;
    state.hasPartialIndex = true;
    return { sql: "CREATE INDEX t_partial_idx ON t (a) WHERE a > 0", isQuery: false };
  }
  if (op.kind === "upsert") {
    const id = state.nextId++;
    if (!state.liveIds.includes(id)) state.liveIds.push(id);
    state.liveIds.sort((x, y) => x - y);
    const cols =
      state.schemaKind === "default"
        ? `(${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${sqlLiteral(op.c)})`
        : `(${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)})`;
    const conflict =
      op.mode === "nothing"
        ? " ON CONFLICT (id) DO NOTHING"
        : ` ON CONFLICT (id) DO UPDATE SET a = EXCLUDED.a, b = EXCLUDED.b`;
    const insertCols = state.schemaKind === "default" ? "(id, a, b, c)" : "(id, a, b)";
    return { sql: `INSERT INTO t ${insertCols} VALUES ${cols}${conflict}`, isQuery: false };
  }
  if (op.kind === "returning_insert") {
    const id = state.nextId++;
    state.liveIds.push(id);
    const vals =
      state.schemaKind === "default"
        ? `(${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)}, ${sqlLiteral(op.c)})`
        : `(${id}, ${sqlLiteral(op.a)}, ${sqlLiteral(op.b)})`;
    const insertCols = state.schemaKind === "default" ? "(id, a, b, c)" : "(id, a, b)";
    return { sql: `INSERT INTO t ${insertCols} VALUES ${vals} RETURNING id, a`, isQuery: true };
  }
  if (op.kind === "returning_update") {
    const id = pickId(state, op.pick);
    if (id === null) return null;
    return { sql: `UPDATE t SET a = a + 1 WHERE id = ${id} RETURNING id, a`, isQuery: true };
  }
  if (op.kind === "update_from") {
    const id = pickId(state, op.pick);
    if (id === null || state.liveIds.length < 2) return null;
    const other = state.liveIds.find((x) => x !== id);
    if (other === undefined) return null;
    return {
      sql: `UPDATE t SET b = 'from' FROM t AS src WHERE t.id = ${id} AND src.id = ${other}`,
      isQuery: false,
    };
  }
  if (op.kind === "delete_using") {
    const id = pickId(state, op.pick);
    if (id === null) return null;
    state.liveIds = state.liveIds.filter((x) => x !== id);
    return { sql: `DELETE FROM t USING t AS u WHERE t.id = ${id} AND u.id = t.id`, isQuery: false };
  }
  if (op.kind === "checkpoint") {
    return { sql: "<checkpoint>", isQuery: false };
  }
  return null;
}

const nullableIntArb: fc.Arbitrary<number | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 4, arbitrary: intArb },
);
const nullableTextArb: fc.Arbitrary<string | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 4, arbitrary: textArb },
);
const nullableRealArb: fc.Arbitrary<number | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 4, arbitrary: realArb },
);
const pickArb: fc.Arbitrary<number> = fc.nat({ max: 999 });

export const statefulOpArb: fc.Arbitrary<StatefulOp> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("insert_many" as const), a: nullableIntArb, b: nullableTextArb }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "update_many" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "fail" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "prepare_sql" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "execute_sql" as const }) },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("insert" as const),
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("update" as const),
      pick: pickArb,
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("delete" as const), pick: pickArb }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("select_scan" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("select_agg" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("begin" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("commit" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("rollback" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("savepoint" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("rollback_to" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("release" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("upsert" as const),
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
      mode: fc.constantFrom("nothing" as const, "update" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("returning_insert" as const),
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("returning_update" as const), pick: pickArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("update_from" as const), pick: pickArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete_using" as const), pick: pickArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("checkpoint" as const) }) },
);

export const mixedOpArb: fc.Arbitrary<MixedOp> = fc.oneof(
  { weight: 12, arbitrary: statefulOpArb },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("add_column" as const), def: textArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("create_index" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("drop_index" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("create_view" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("drop_view" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("create_matview" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("refresh_matview" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("create_partial_index" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("upsert" as const),
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
      mode: fc.constantFrom("nothing" as const, "update" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("returning_insert" as const),
      a: nullableIntArb,
      b: nullableTextArb,
      c: nullableRealArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("returning_update" as const), pick: pickArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("update_from" as const), pick: pickArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete_using" as const), pick: pickArb }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("checkpoint" as const) }) },
);

export const schemaKindArb: fc.Arbitrary<SchemaKind> = fc.constantFrom(
  "default",
  "simple",
  "with_view",
  "with_matview",
  "with_sequence",
  "multi_schema",
  "with_jsonb",
  "with_numeric",
  "with_array",
);
