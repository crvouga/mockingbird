import { bindValueToTyped, datumToJs } from "../api/bind.ts";
import type {
  ColumnRef,
  CommonTableExpr,
  Expr,
  FromItem,
  FuncCall,
  GroupItem,
  OrderByItem,
  SelectBody,
  SelectCore,
  SelectStmt,
  SelectTarget,
  SetOp,
  Statement,
  ValuesBody,
  WithClause,
} from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import type { EvalScope } from "../expressions/eval.ts";
import { checkBoolExprType, evalAsPredicate, evalExpr } from "../expressions/eval.ts";
import { createAggregate, isAggregateName, isOrderedSetAggregate, unifyAggType } from "../functions/aggregates.ts";
import { evalFuzzystrmatchFunction } from "../functions/fuzzystrmatch.ts";
import { evalPgStatStatementsFunction, PG_STAT_STATEMENTS_BODY } from "../functions/pg-stat-statements.ts";
import { evalPgcryptoFunction } from "../functions/pgcrypto.ts";
import { evalPgTrgmFunction } from "../functions/pgtrgm.ts";
import { evalPgvectorFunction } from "../functions/pgvector.ts";
import { getSrfFunctions, isSrfName, type SrfColumnDefs } from "../functions/srf.ts";
import { conjunctions, joinKeyFromRow, rowsMatchEqKeys } from "../planner/access.ts";
import { chooseReadPath, readIndexRows } from "../planner/read-path.ts";
import { checkStatementTimeout } from "../runtime/statement-timeout.ts";
import { catalogRelation } from "../schema/catalog.ts";
import type { FunctionData } from "../storage/database-state.ts";
import { canImplicitCast, castTo, unifyTypes } from "../types/cast.ts";
import { compareText } from "../types/collation.ts";
import { datumCompare, datumKey } from "../types/compare.ts";
import { resolveTypeName } from "../types/resolve.ts";
import {
  type Datum,
  type PgRecord,
  type TypedValue,
  type TypeId,
  type TypeMod,
  tv,
  typeDisplayName,
  UNKNOWN,
} from "../types/value.ts";
import { atomicFunctionContext } from "./call.ts";
import { traceRows } from "./execution-trace.ts";
import { materializeJsonTable } from "./json-table.ts";
import { callPlpgsqlScalar, callPlpgsqlSet } from "./plpgsql.ts";
import {
  childEnv,
  type ExecEnv,
  type ExecResult,
  inferColumnName,
  type Relation,
  RowScope,
  relationResult,
} from "./relation.ts";
import { plainTableScan, scanTableRows } from "./scan.ts";
import { executeSearchCycleCte } from "./search-cycle.ts";
import {
  activeStatementCache,
  catalogCacheKey,
  hashableEquality,
  keyColumnRefs,
  mayBeVolatile,
  noteUserFunctionCall,
  OuterAccessTracker,
  plansFor,
  type SemiJoinPlan,
  type StatementCache,
} from "./subquery-plan.ts";
import { systemColumns, withSystemValues } from "./system-columns.ts";
import { computeWindowValues } from "./window.ts";

// ---------------------------------------------------------------------------
// statement runner indirection (data-modifying CTEs, SQL function bodies)
// execute.ts registers itself here to avoid import cycles.
// ---------------------------------------------------------------------------

export type StatementRunner = (env: ExecEnv, stmt: Statement) => ExecResult;
let statementRunner: StatementRunner | null = null;
export function setStatementRunner(r: StatementRunner): void {
  statementRunner = r;
}
export function runStatement(env: ExecEnv, stmt: Statement): ExecResult {
  if (!statementRunner) throw pgError("internal", "statement runner not initialized");
  return statementRunner(env, stmt);
}

// ---------------------------------------------------------------------------
// structural expression equality (GROUP BY matching)
// ---------------------------------------------------------------------------

export function exprEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => exprEq(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of keys) {
    if (!exprEq(ao[k], bo[k])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// eval scope plumbing
// ---------------------------------------------------------------------------

export interface ScopeExtras {
  aggMap?: Map<FuncCall, TypedValue> | null;
  windowAt?: (call: FuncCall) => TypedValue | undefined;
  exprOverride?: (e: Expr) => TypedValue | undefined;
  groupingValue?: (e: Expr) => TypedValue | undefined;
  /** grouped context: bare column refs that survive overrides are errors */
  strictGrouping?: boolean;
  /**
   * The expression is evaluated against an all-NULL probe row only for its type (plan-time checks,
   * the output types of a query with no rows). An EXISTS is bool whatever it finds, so its subquery
   * is analysed over empty relations instead of being run (#897).
   */
  typeProbe?: boolean;
}

export function makeEvalScope(env: ExecEnv, scope: RowScope | null, extras?: ScopeExtras): EvalScope {
  return {
    lookupColumn(parts) {
      const v = scope?.lookup(parts);
      if (v === undefined) return undefined;
      if (extras?.strictGrouping) {
        throw pgError(
          "grouping_error",
          `column "${parts.join(".")}" must appear in the GROUP BY clause or be used in an aggregate function`,
          "42803",
        );
      }
      return v;
    },
    exprOverride: extras?.exprOverride,
    param(index) {
      const p = env.params?.[index - 1];
      if (p === undefined) throw pgError("undefined_parameter", `there is no parameter $${index}`, "42P02");
      return p;
    },
    execScalarSubquery(q, width = 1) {
      const rel = subqueryRelation(env, scope, q);
      if (width > 1) {
        checkRowSubqueryWidth(rel, width);
        if (rel.rows.length > 1) {
          throw pgError(
            "cardinality_violation",
            "more than one row returned by a subquery used as an expression",
            "21000",
          );
        }
        const row = rel.rows[0];
        return tv("record", row ? rowSubqueryRecord(rel, row) : null);
      }
      if (rel.columns.length !== 1) {
        throw pgError("cardinality_violation", "subquery must return only one column", "42601");
      }
      if (rel.rows.length > 1) {
        throw pgError(
          "cardinality_violation",
          "more than one row returned by a subquery used as an expression",
          "21000",
        );
      }
      const t = rel.columns[0]!.type;
      return tv(t === UNKNOWN ? "text" : t, rel.rows[0]?.[0] ?? null);
    },
    execExistsSubquery(q) {
      if (extras?.typeProbe) {
        executeSelectStmt({ ...childEnv(env, scope), shapeOnly: true }, q);
        return false;
      }
      return subqueryExists(env, scope, q);
    },
    execColumnSubquery(q, width = 1) {
      const rel = subqueryRelation(env, scope, q);
      if (width > 1) {
        checkRowSubqueryWidth(rel, width);
        return { type: "record", values: rel.rows.map((row) => rowSubqueryRecord(rel, row)) };
      }
      if (rel.columns.length !== 1) {
        throw pgError("cardinality_violation", "subquery has too many columns", "42601");
      }
      const t = rel.columns[0]!.type;
      return { type: t === UNKNOWN ? "text" : t, values: rel.rows.map((r) => r[0] ?? null) };
    },
    aggValue(node) {
      const map = extras?.aggMap;
      if (!map) return undefined;
      const direct = map.get(node);
      if (direct !== undefined) return direct;
      for (const [call, value] of map) {
        if (exprEq(call, node)) return value;
      }
      return undefined;
    },
    windowValue(node) {
      if (!node.over) return undefined;
      return extras?.windowAt?.(node);
    },
    groupingValue(node) {
      return extras?.groupingValue?.(node);
    },
    callUserFunction(name, args, node) {
      const bound = bindUserFunctionCall(env, name, args, node.argNames);
      if (!bound) return undefined;
      return callSqlFunctionScalar(env, bound.fn, bound.args);
    },
    callStatefulFunction: undefined,
  };
}

// ---------------------------------------------------------------------------
// subquery memo, hash semi / anti join, catalog memo (#765)
// ---------------------------------------------------------------------------

/**
 * The rows of a subquery for one outer row. Within one statement, a subquery that did not read the
 * outer row (and calls nothing volatile) is run once and its relation reused for every later row.
 */
function subqueryRelation(env: ExecEnv, scope: RowScope | null, q: SelectStmt): Relation {
  // a shape-only run sees empty relations: nothing it computes may be memoized for real runs
  const cache = env.shapeOnly ? null : activeStatementCache(env.ctx.state, env.stmtCache);
  if (!cache) return executeSelectStmt(childEnv(env, scope), q);
  const plans = plansFor(cache, env.ctes);
  const plan = plans.get(q);
  if (plan) return plan.kind === "constant" ? plan.rel : executeSelectStmt(childEnv(env, scope), q);
  if (mayBeVolatile(env.ctx.state, q)) {
    plans.set(q, { kind: "uncached" });
    return executeSelectStmt(childEnv(env, scope), q);
  }
  const tracker = new OuterAccessTracker(scope);
  const rel = executeSelectStmt(childEnv(env, tracker), q);
  plans.set(q, tracker.touched ? { kind: "correlated" } : { kind: "constant", rel });
  return rel;
}

/** EXISTS (q) for one outer row: a hash probe when q is an equality-correlated semi join, else q's rows. */
function subqueryExists(env: ExecEnv, scope: RowScope | null, q: SelectStmt): boolean {
  const cache = env.shapeOnly ? null : activeStatementCache(env.ctx.state, env.stmtCache);
  if (cache) {
    const plans = plansFor(cache, env.ctes);
    let plan = plans.get(q);
    if (plan === undefined) {
      if (mayBeVolatile(env.ctx.state, q)) {
        plan = { kind: "uncached" };
        plans.set(q, plan);
      } else {
        const semi = buildSemiJoin(env, scope, q);
        if (semi) {
          plan = semi;
          plans.set(q, semi);
        }
      }
    }
    if (plan?.kind === "semi") {
      const hit = probeSemiJoin(env, scope, q, plan);
      if (hit !== undefined) return hit;
      return executeSelectStmt(childEnv(env, scope), q).rows.length > 0;
    }
  }
  return subqueryRelation(env, scope, q).rows.length > 0;
}

/** EXISTS only asks whether a row comes out: a target list that cannot fail or multiply rows is ignored. */
function inertExistsTarget(e: Expr, resolvesInner: (parts: string[]) => boolean, rangeVars: Set<string>): boolean {
  switch (e.type) {
    case "number_lit":
    case "string_lit":
    case "null_lit":
    case "bool_lit":
      return true;
    case "colref":
      return resolvesInner(e.parts);
    case "star":
      return !e.table || rangeVars.has(e.table[e.table.length - 1]!);
    default:
      return false;
  }
}

/**
 * Decorrelate `EXISTS (SELECT … FROM f WHERE inner = outer AND rest)`: run the subquery once without
 * the correlating equalities and keep the inner key of each row that passes `rest`. Only when nothing
 * but those equalities reads the outer row (checked by running with an access tracker), and the shape
 * cannot change the answer (no LIMIT / GROUP BY / aggregates / SRF targets). Any error → null, and
 * the subquery runs per row as before, raising whatever it raises.
 */
function buildSemiJoin(env: ExecEnv, scope: RowScope | null, q: SelectStmt): SemiJoinPlan | null {
  if (q.with || q.limit || q.offset || q.limitWithTies || q.orderBy.length > 0) return null;
  const core = q.body;
  if (core.type !== "select_core" || !core.where || core.groupBy || core.having || core.windows.length > 0) return null;
  if (core.distinct?.on) return null;
  const conj = conjunctions(core.where);
  const eqs = conj.filter((c) => c.type === "binop" && c.op === "=");
  if (eqs.length === 0) return null;
  const tracker = new OuterAccessTracker(scope);
  const benv = childEnv(env, tracker);
  try {
    const others = conj.filter((c) => !eqs.includes(c));
    const joinHint = others.reduce<Expr | null>(
      (acc, c) => (acc === null ? c : { type: "binop", op: "and", left: acc, right: c }),
      null,
    );
    const source = buildFrom(benv, core.from, joinHint);
    if (tracker.touched) return null;
    const { columns, rows } = source.rel;
    const rangeVars = source.rangeVars;
    const probe = new RowScope(
      columns,
      columns.map(() => null),
      null,
      rangeVars,
    );
    const resolvesInner = (parts: string[]) => probe.lookup(parts) !== undefined;
    if (!core.targets.every((t) => inertExistsTarget(t.expr, resolvesInner, rangeVars))) return null;
    const innerExprs: Expr[] = [];
    const outerExprs: Expr[] = [];
    const correlating = new Set<Expr>();
    for (const c of eqs) {
      if (c.type !== "binop") continue;
      const l = keyColumnRefs(c.left);
      const r = keyColumnRefs(c.right);
      if (!l || !r || l.length === 0 || r.length === 0) continue;
      const lInner = l.map(resolvesInner);
      const rInner = r.map(resolvesInner);
      if (lInner.every(Boolean) && !rInner.some(Boolean)) {
        innerExprs.push(c.left);
        outerExprs.push(c.right);
        correlating.add(c);
      } else if (rInner.every(Boolean) && !lInner.some(Boolean)) {
        innerExprs.push(c.right);
        outerExprs.push(c.left);
        correlating.add(c);
      }
    }
    if (correlating.size === 0) return null;
    const rest = conj.filter((c) => !correlating.has(c));
    const keys: TypedValue[][] = [];
    const innerTypes: Array<TypeId | null> = innerExprs.map(() => null);
    for (const row of rows) {
      const rowScope = new RowScope(columns, row, tracker, rangeVars);
      if (!rest.every((c) => evalPredicate(benv, rowScope, c))) continue;
      const tuple = innerExprs.map((e) => evalScalar(benv, rowScope, e));
      for (let i = 0; i < tuple.length; i++) {
        const seen = innerTypes[i];
        if (seen === null) innerTypes[i] = tuple[i]!.t;
        else if (seen !== tuple[i]!.t) return null;
      }
      if (tuple.some((v) => v.v === null)) continue;
      keys.push(tuple);
    }
    if (tracker.touched) return null;
    if (innerTypes.some((t) => t === UNKNOWN)) return null;
    return {
      kind: "semi",
      outerExprs,
      keys,
      innerTypes: innerTypes.map((t) => t ?? UNKNOWN),
      columns,
      rangeVars,
      sigs: new Map(),
    };
  } catch {
    return null;
  }
}

function semiKey(env: ExecEnv, types: TypeId[], values: TypedValue[]): string {
  let key = "";
  for (let i = 0; i < values.length; i++) {
    const t = types[i]!;
    key += `${datumKey(t, castTo(env.ctx, values[i]!, t, {}).v)}\u0001`;
  }
  return key;
}

/** EXISTS for one outer row from a semi join plan; undefined = run the subquery for this row instead. */
function probeSemiJoin(env: ExecEnv, scope: RowScope | null, q: SelectStmt, plan: SemiJoinPlan): boolean | undefined {
  let values: TypedValue[];
  try {
    values = plan.outerExprs.map((e) => evalScalar(env, scope, e));
  } catch {
    return undefined;
  }
  const sig = values.map((v) => v.t).join("\u0001");
  let hashed = plan.sigs.get(sig);
  if (hashed === undefined) {
    hashed = hashSemiKeys(env, scope, q, plan, values);
    plan.sigs.set(sig, hashed);
  }
  if (hashed === null) return undefined;
  if (plan.keys.length === 0 || values.some((v) => v.v === null)) return false;
  try {
    return hashed.set.has(semiKey(env, hashed.types, values));
  } catch {
    return undefined;
  }
}

function hashSemiKeys(
  env: ExecEnv,
  scope: RowScope | null,
  q: SelectStmt,
  plan: SemiJoinPlan,
  values: TypedValue[],
): { types: TypeId[]; set: Set<string> } | null {
  try {
    // the plan-time WHERE check the subquery makes on every run, for these outer types
    checkPredicateType(childEnv(env, scope), plan.columns, plan.rangeVars, (q.body as SelectCore).where!, "WHERE");
    if (plan.keys.length === 0) return { types: [], set: new Set() };
    const types: TypeId[] = [];
    for (let i = 0; i < values.length; i++) {
      const inner = plan.innerTypes[i]!;
      const outer = values[i]!.t;
      const unified = hashableEquality(inner, outer) ? unifyTypes(inner, outer) : null;
      if (unified === null) return null;
      types.push(unified);
    }
    const set = new Set<string>();
    for (const k of plan.keys) set.add(semiKey(env, types, k));
    return { types, set };
  } catch {
    return null;
  }
}

/** A pg_catalog / information_schema relation, built once per statement for the role and search_path in effect. */
function statementCatalogRelation(env: ExecEnv, schema: string, name: string): Relation | null {
  const cache = activeStatementCache(env.ctx.state, env.stmtCache);
  const key = cache ? catalogCacheKey(schema, name) : null;
  if (cache && key !== null) {
    const hit = cache.catalogs.get(key);
    if (hit) return hit;
  }
  const rel = catalogRelation(env.ctx, schema, name);
  if (rel && cache && key !== null) {
    cache.catalogs.set(key, rel);
    cache.catalogRows.add(rel.rows);
  }
  return rel;
}

/**
 * Rows of a memoized catalog scan that can satisfy `WHERE … AND col = v AND …`, where `v` does not
 * read the catalog row (a constant, parameter or outer column): a hash lookup on `col`, built once
 * per statement. The caller still applies the whole WHERE to them. Null = scan every row.
 */
function catalogKeyCandidates(
  env: ExecEnv,
  where: Expr,
  columns: Relation["columns"],
  rangeVars: Set<string>,
  rows: Datum[][],
): Datum[][] | null {
  const cache = activeStatementCache(env.ctx.state, env.stmtCache);
  if (!cache?.catalogRows.has(rows)) return null;
  const probe = new RowScope(
    columns,
    columns.map(() => null),
    null,
    rangeVars,
  );
  for (const c of conjunctions(where)) {
    if (c.type !== "binop" || c.op !== "=") continue;
    for (const [col, other] of [
      [c.left, c.right],
      [c.right, c.left],
    ] as const) {
      if (col.type !== "colref") continue;
      const colIdx = resolveColIdx(columns, col.parts);
      if (colIdx === null) continue;
      try {
        const refs = keyColumnRefs(other);
        if (!refs || refs.some((parts) => probe.lookup(parts) !== undefined)) continue;
        if (mayBeVolatile(env.ctx.state, other)) continue;
        const colType = columns[colIdx]!.type;
        let value = evalScalar(env, env.outer, other);
        if (value.t === UNKNOWN) value = castTo(env.ctx, value, colType, {});
        if (!hashableEquality(colType, value.t)) continue;
        if (value.v === null) return [];
        const type = unifyTypes(colType, value.t);
        if (type === null) continue;
        const index = catalogKeyIndex(env, cache, rows, colIdx, colType, type);
        const positions = index.get(datumKey(type, castTo(env.ctx, value, type, {}).v)) ?? [];
        return positions.map((p) => rows[p]!);
      } catch {}
    }
  }
  return null;
}

function catalogKeyIndex(
  env: ExecEnv,
  cache: StatementCache,
  rows: Datum[][],
  colIdx: number,
  colType: TypeId,
  type: TypeId,
): Map<string, number[]> {
  let byColumn = cache.keyIndexes.get(rows);
  if (!byColumn) {
    byColumn = new Map();
    cache.keyIndexes.set(rows, byColumn);
  }
  const id = `${colIdx}:${type}`;
  let index = byColumn.get(id);
  if (!index) {
    index = new Map();
    for (let i = 0; i < rows.length; i++) {
      const v = rows[i]![colIdx] ?? null;
      if (v === null) continue;
      const key = datumKey(type, castTo(env.ctx, tv(colType, v), type, {}).v);
      const list = index.get(key);
      if (list) list.push(i);
      else index.set(key, [i]);
    }
    byColumn.set(id, index);
  }
  return index;
}

/** a row subquery (`(a, b) IN (SELECT x, y ...)`) must project exactly as many columns as the row has fields */
function checkRowSubqueryWidth(rel: Relation, width: number): void {
  if (rel.columns.length > width) throw pgError("cardinality_violation", "subquery has too many columns", "42601");
  if (rel.columns.length < width) throw pgError("cardinality_violation", "subquery has too few columns", "42601");
}

function rowSubqueryRecord(rel: Relation, row: Datum[]): Datum {
  return {
    kind: "pgrecord",
    types: rel.columns.map((c) => (c.type === UNKNOWN ? "text" : c.type)),
    values: row.slice(0, rel.columns.length),
  };
}

export function evalScalar(env: ExecEnv, scope: RowScope | null, e: Expr, extras?: ScopeExtras): TypedValue {
  return evalExpr(env.ctx, makeEvalScope(env, scope, extras), e);
}

/** SQL three-valued predicate: null → false */
export function evalPredicate(
  env: ExecEnv,
  scope: RowScope | null,
  e: Expr,
  extras?: ScopeExtras,
  kind = "WHERE",
): boolean {
  const v = evalScalar(env, scope, e, extras);
  return evalAsPredicate(env.ctx, kind, v);
}

// ---------------------------------------------------------------------------
// user-defined LANGUAGE sql functions
// ---------------------------------------------------------------------------

export function resolveUserFunction(env: ExecEnv, name: string[], argCount: number): FunctionData | null {
  const candidates = env.ctx.state.findFunctions(name);
  for (const fn of candidates) {
    const required = fn.argDefaults.filter((d) => d === null).length;
    if (argCount >= required && argCount <= fn.argTypes.length) return fn;
  }
  return null;
}

/** Prefer a UDF whose declared types accept the actual args via implicit cast. */
export function resolveUserFunctionForArgs(env: ExecEnv, name: string[], args: TypedValue[]): FunctionData | null {
  const candidates = env.ctx.state.findFunctions(name);
  for (const fn of candidates) {
    const required = fn.argDefaults.filter((d) => d === null).length;
    if (args.length < required || args.length > fn.argTypes.length) continue;
    let ok = true;
    for (let i = 0; i < args.length; i++) {
      if (!canImplicitCast(args[i]!.t, fn.argTypes[i]!)) {
        ok = false;
        break;
      }
    }
    if (ok) return fn;
  }
  return null;
}

/**
 * Resolve a UDF call and lay its arguments out positionally. Named notation
 * (`f(b => 5, a => 7)`, mixed `f(7, b => 5)`) binds each named value to the
 * parameter of that name and fills the skipped parameters from their defaults;
 * a candidate without a matching parameter name or a default for every gap is
 * not a match (PostgreSQL raises 42883 then).
 */
/** A procedure called like a function (`SELECT p()`): PostgreSQL resolves it, then refuses it. */
function procedureInExpression(name: string[], args: TypedValue[]): Error {
  return pgError(
    "wrong_object_type",
    `${name.join(".")}(${args.map((a) => typeDisplayName(a.t)).join(", ")}) is a procedure`,
    "42809",
  );
}

export function bindUserFunctionCall(
  env: ExecEnv,
  name: string[],
  args: TypedValue[],
  argNames: readonly (string | null)[] | undefined,
): { fn: FunctionData; args: TypedValue[] } | null {
  if (!argNames || argNames.every((n) => n === null)) {
    const fn = resolveUserFunctionForArgs(env, name, args);
    if (fn?.kind === "p") throw procedureInExpression(name, args);
    return fn ? { fn, args } : null;
  }
  for (const fn of env.ctx.state.findFunctions(name)) {
    const slots: Array<TypedValue | undefined> = new Array(fn.argTypes.length).fill(undefined);
    let ok = args.length <= fn.argTypes.length;
    for (let i = 0; ok && i < args.length; i++) {
      const n = argNames[i] ?? null;
      const idx = n === null ? i : fn.argNames.indexOf(n);
      if (idx < 0 || slots[idx] !== undefined || !canImplicitCast(args[i]!.t, fn.argTypes[idx]!)) ok = false;
      else slots[idx] = args[i]!;
    }
    if (!ok) continue;
    if (slots.some((s, i) => s === undefined && !fn.argDefaults[i])) continue;
    if (fn.kind === "p") throw procedureInExpression(name, args);
    const bound = slots.map((s, i) => s ?? evalScalar(env, null, fn.argDefaults[i]!));
    return { fn, args: bound };
  }
  return null;
}

function functionEnv(env: ExecEnv, fn: FunctionData, args: TypedValue[]): ExecEnv {
  // cast args to declared types; fill defaults
  const bound: TypedValue[] = [];
  for (let i = 0; i < fn.argTypes.length; i++) {
    if (i < args.length) {
      bound.push(castTo(env.ctx, args[i]!, fn.argTypes[i]!, {}));
    } else {
      const dflt = fn.argDefaults[i];
      if (!dflt) throw pgError("undefined_function", `function ${fn.name} argument ${i + 1} missing`, "42883");
      bound.push(castTo(env.ctx, evalScalar(env, null, dflt), fn.argTypes[i]!, {}));
    }
  }
  const fnEnv: ExecEnv = {
    ctx: env.ctx,
    params: bound,
    ctes: new Map(),
    outer: null,
    allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
  };
  // named args resolve like columns of a phantom row
  const namedCols = fn.argNames.map((n, i) => ({ n, i })).filter((x): x is { n: string; i: number } => x.n !== null);
  if (namedCols.length > 0) {
    const cols = namedCols.map(({ n, i }) => ({ name: n, type: fn.argTypes[i] ?? "text", table: null }));
    const row = namedCols.map(({ i }) => bound[i]!.v);
    fnEnv.outer = new RowScope(cols, row, null);
  }
  return fnEnv;
}

export function runFunctionBody(env: ExecEnv, fn: FunctionData, args: TypedValue[]): ExecResult | null {
  if (fn.strict && args.some((a) => a.v === null)) return null;
  if (!fn.body || fn.body.length === 0) {
    throw pgError("unsupported", `function ${fn.name} has no executable body`);
  }
  const fnEnv = functionEnv(env, fn, args);
  let last: ExecResult | null = null;
  for (const stmt of fn.body) {
    last = runStatement(fnEnv, stmt);
  }
  return last;
}

export function withFunctionSettings<T>(env: ExecEnv, fn: FunctionData, run: () => T): T {
  const state = env.ctx.state;
  const saved = new Map(state.localSettings);
  for (const [name, value] of Object.entries(fn.settings ?? {})) state.localSettings.set(name, value);
  try {
    return run();
  } finally {
    state.localSettings = saved;
  }
}

export function callSqlFunctionScalar(env: ExecEnv, fn: FunctionData, args: TypedValue[]): TypedValue {
  noteUserFunctionCall(env.stmtCache, fn.volatility);
  return atomicFunctionContext(() => withFunctionSettings(env, fn, () => callSqlFunctionScalarBody(env, fn, args)));
}

function callSqlFunctionScalarBody(env: ExecEnv, fn: FunctionData, args: TypedValue[]): TypedValue {
  const retT = fn.returns ?? "text";
  // a void result is a non-NULL datum (it prints as '') from PL/pgSQL and C-level functions, but
  // NULL from a LANGUAGE sql function; a strict function called with a NULL argument yields NULL
  const strictNull = fn.strict && args.some((a) => a.v === null);
  if (fn.language === "plpgsql") {
    const result = callPlpgsqlScalar(env, fn, args);
    return retT === "void" ? tv("void", strictNull ? null : "") : result;
  }
  if (fn.language === "internal") {
    if (fn.rawBody === "pg_trgm") return evalPgTrgmFunction(env.ctx, fn, args);
    if (fn.rawBody === "fuzzystrmatch") return evalFuzzystrmatchFunction(env.ctx, fn, args);
    if (fn.rawBody === "vector") return evalPgvectorFunction(env.ctx, fn, args);
    if (fn.rawBody === PG_STAT_STATEMENTS_BODY) return evalPgStatStatementsFunction(env.ctx, fn, args);
    return evalPgcryptoFunction(env.ctx, fn, args);
  }
  if (fn.language === "js") {
    if (!fn.jsImpl) {
      throw pgError("undefined_function", `JavaScript function ${fn.name} is not registered`, "42883");
    }
    if (fn.strict && args.some((a) => a.v === null)) return tv(retT, null);
    const jsArgs = args.map((a) => datumToJs(a.t, a.v, env.ctx));
    const out = fn.jsImpl(...jsArgs);
    if (retT === "void") return tv("void", "");
    if (out === null || out === undefined) return tv(retT, null);
    return castTo(env.ctx, bindValueToTyped(out, 0), retT, {});
  }
  const last = runFunctionBody(env, fn, args);
  if (retT === "void") return tv("void", null);
  if (last === null) return tv(retT, null);
  if (fn.returnsSet || fn.returnsTable) {
    throw pgError("feature_not_supported", `set-returning function ${fn.name} called in scalar context`, "0A000");
  }
  const raw = last.rows[0]?.[0] ?? null;
  const rawT = last.columns[0]?.type ?? retT;
  if (raw === null) return tv(retT, null);
  return castTo(env.ctx, tv(rawT, raw), retT, {});
}

export function callSqlFunctionSet(env: ExecEnv, fn: FunctionData, args: TypedValue[]): Relation {
  noteUserFunctionCall(env.stmtCache, fn.volatility);
  return atomicFunctionContext(() => withFunctionSettings(env, fn, () => callSqlFunctionSetBody(env, fn, args)));
}

function callSqlFunctionSetBody(env: ExecEnv, fn: FunctionData, args: TypedValue[]): Relation {
  if (fn.language === "plpgsql") {
    return callPlpgsqlSet(env, fn, args);
  }
  const last = runFunctionBody(env, fn, args);
  if (last === null) return { columns: [], rows: [] };
  if (fn.returnsTable) {
    const cols = fn.returnsTable.map((c) => ({ name: c.name, type: c.type, table: null }));
    const rows = last.rows.map((r) =>
      fn.returnsTable!.map((c, i) => {
        const raw = r[i] ?? null;
        if (raw === null) return null;
        const srcT = last.columns[i]?.type ?? c.type;
        return castTo(env.ctx, tv(srcT, raw), c.type, {}).v;
      }),
    );
    return { columns: cols, rows };
  }
  const retT = fn.returns ?? "text";
  const rows = last.rows.map((r) => {
    const raw = r[0] ?? null;
    if (raw === null) return [null];
    const srcT = last.columns[0]?.type ?? retT;
    return [castTo(env.ctx, tv(srcT, raw), retT, {}).v];
  });
  return { columns: [{ name: fn.name, type: retT, table: null }], rows };
}

// ---------------------------------------------------------------------------
// WITH (CTEs)
// ---------------------------------------------------------------------------

function referencesRelation(node: unknown, name: string): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((n) => referencesRelation(n, name));
  const o = node as Record<string, unknown>;
  if (o.type === "from_table" && Array.isArray(o.name) && o.name.length === 1 && o.name[0] === name) return true;
  for (const k of Object.keys(o)) {
    if (referencesRelation(o[k], name)) return true;
  }
  return false;
}

function applyCteColumnNames(rel: Relation, cte: CommonTableExpr): Relation {
  const columns = rel.columns.map((c, i) => ({
    name: cte.columns?.[i] ?? c.name,
    type: c.type,
    mod: c.mod,
    table: null as string | null,
  }));
  if (cte.columns && cte.columns.length > rel.columns.length) {
    throw pgError(
      "syntax",
      `WITH query "${cte.name}" has ${rel.columns.length} columns available but ${cte.columns.length} columns specified`,
      "42P10",
    );
  }
  return { columns, rows: rel.rows };
}

export function applyWith(env: ExecEnv, w: WithClause | null): ExecEnv {
  if (!w) return env;
  const ctes = new Map(env.ctes);
  for (const cte of w.ctes) {
    const scopedEnv: ExecEnv = {
      ctx: env.ctx,
      params: env.params,
      ctes,
      outer: env.outer,
      allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
      stmtCache: env.stmtCache,
    };
    let rel: Relation;
    if (
      w.recursive &&
      cte.query.type === "select" &&
      cte.query.body.type === "setop" &&
      cte.query.body.op === "union" &&
      referencesRelation(cte.query.body.right, cte.name)
    ) {
      rel =
        cte.search || cte.cycle
          ? executeSearchCycleCte(scopedEnv, cte, cte.query, {
              executeBody,
              evalConst: (e, expr) => evalScalar(e, null, expr),
            })
          : executeRecursiveCte(scopedEnv, cte, cte.query);
    } else if (cte.search || cte.cycle) {
      throw pgError("syntax", "WITH query is not recursive", "42601");
    } else if (cte.query.type === "select") {
      rel = executeSelectStmt(scopedEnv, cte.query);
    } else {
      // data-modifying CTE
      const res = runStatement(scopedEnv, cte.query);
      rel = {
        columns: res.columns.map((c) => ({ name: c.name, type: c.type, table: null })),
        rows: res.rows,
      };
    }
    ctes.set(cte.name, applyCteColumnNames(rel, cte));
  }
  return {
    ctx: env.ctx,
    params: env.params,
    ctes,
    outer: env.outer,
    allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
    stmtCache: env.stmtCache,
  };
}

const MAX_RECURSION_ITERATIONS = 200_000;
const MAX_RECURSION_ROWS = 5_000_000;

function executeRecursiveCte(env: ExecEnv, cte: CommonTableExpr, query: SelectStmt): Relation {
  const body = query.body as SetOp;
  const base = executeBody(env, body.left);
  const columns = base.columns.map((c, i) => ({
    name: cte.columns?.[i] ?? c.name,
    type: c.type === UNKNOWN ? ("text" as TypeId) : c.type,
    table: null as string | null,
  }));
  const seen = new Set<string>();
  const keyOf = (row: Datum[]) =>
    row.map((v, i) => (v === null ? "\u0000N" : datumKey(columns[i]!.type, v))).join("\u0001");

  let result: Datum[][] = [];
  let working: Datum[][] = [];
  for (const row of base.rows) {
    if (!body.all) {
      const k = keyOf(row);
      if (seen.has(k)) continue;
      seen.add(k);
    }
    result.push(row);
    working.push(row);
  }

  let iterations = 0;
  while (working.length > 0) {
    if (++iterations > MAX_RECURSION_ITERATIONS) {
      throw pgError("program_limit_exceeded", "recursive query iteration limit exceeded", "54000");
    }
    const iterCtes = new Map(env.ctes);
    iterCtes.set(cte.name, { columns, rows: working });
    const iterEnv: ExecEnv = {
      ctx: env.ctx,
      params: env.params,
      ctes: iterCtes,
      outer: env.outer,
      allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
      stmtCache: env.stmtCache,
    };
    const step = executeBody(iterEnv, body.right);
    if (step.columns.length !== columns.length) {
      throw pgError("syntax", "each UNION query must have the same number of columns", "42601");
    }
    const next: Datum[][] = [];
    for (const raw of step.rows) {
      const row = raw.map((v, i) => {
        if (v === null) return null;
        const srcT = step.columns[i]!.type;
        return castTo(env.ctx, tv(srcT === UNKNOWN ? "text" : srcT, v), columns[i]!.type, {}).v;
      });
      if (!body.all) {
        const k = keyOf(row);
        if (seen.has(k)) continue;
        seen.add(k);
      }
      next.push(row);
    }
    result = result.concat(next);
    if (result.length > MAX_RECURSION_ROWS) {
      throw pgError("program_limit_exceeded", "recursive query result too large", "54000");
    }
    working = next;
  }

  let rel: Relation = { columns, rows: result };
  if (query.orderBy.length > 0 || query.limit || query.offset) {
    // outer ORDER BY / LIMIT of the recursive CTE query itself
    const sortSpecs = outputOrderSpecs(env, rel, query.orderBy);
    if (sortSpecs.length > 0) sortRows(env, rel, sortSpecs);
    rel = applyLimitOffset(env, rel, query.limit, query.offset);
  }
  return rel;
}

// ---------------------------------------------------------------------------
// FROM clause
// ---------------------------------------------------------------------------

interface Source {
  rel: Relation;
  rangeVars: Set<string>;
}

function renameWithAliases(rel: Relation, label: string | null, colAliases: string[] | null, what: string): Relation {
  const visibleWidth = rel.columns.filter((column) => !column.system).length;
  if (colAliases && colAliases.length > visibleWidth) {
    throw pgError(
      "invalid_column_reference",
      `table "${what}" has ${visibleWidth} columns available but ${colAliases.length} columns specified`,
      "42P10",
    );
  }
  const columns = rel.columns.map((c, i) => ({
    ...c,
    name: c.system ? c.name : (colAliases?.[i] ?? c.name),
    type: c.type === UNKNOWN ? ("text" as TypeId) : c.type,
    table: label,
  }));
  return { columns, rows: rel.rows };
}

function materializeItem(
  env: ExecEnv,
  item: FromItem,
  scope: RowScope | null,
  shapeOnly0 = false,
  where: Expr | null = null,
): Source {
  const started = env.executionTrace ? performance.now() : 0;
  const source = materializeItemImpl(env, item, scope, shapeOnly0, where);
  if (!shapeOnly0) traceRows(env, item, "scan", source.rel.rows.length, performance.now() - started);
  return source;
}

function materializeItemImpl(
  env: ExecEnv,
  item: FromItem,
  scope: RowScope | null,
  shapeOnly0 = false,
  /** the WHERE of a query whose whole FROM is this item: a join may filter its inputs by it */
  where: Expr | null = null,
): Source {
  const shapeOnly = shapeOnly0 || env.shapeOnly === true;
  switch (item.type) {
    case "from_table": {
      const label = item.alias ?? item.name[item.name.length - 1]!;
      // CTE reference (single-part names only)
      if (item.name.length === 1) {
        const cteRel = env.ctes.get(item.name[0]!);
        if (cteRel) {
          return { rel: renameWithAliases(cteRel, label, item.colAliases, label), rangeVars: new Set([label]) };
        }
      }
      const state = env.ctx.state;
      const table = state.findTable(item.name);
      if (table) {
        table.materializeSlab();
        const rel: Relation = {
          columns: [
            ...table.columns.map((c) => ({
              name: c.name,
              type: c.type.id,
              mod: c.type.mod,
              collation: c.collate ?? state.defaultCollation,
              table: label,
            })),
            ...systemColumns(label),
          ],
          rows: shapeOnly
            ? []
            : scanTableRows(env, table, label, item, () =>
                table.serializationRows().map((row, i) => {
                  checkStatementTimeout(state);
                  return withSystemValues(table, row, i);
                }),
              ),
        };
        return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
      }
      const sequence = state.findSequence(item.name);
      if (sequence) {
        if (item.tablesample)
          throw pgError(
            "feature_not_supported",
            "TABLESAMPLE clause can only be applied to tables and materialized views",
            "0A000",
          );
        const rel: Relation = {
          columns: [
            { name: "last_value", type: "int8", table: label },
            { name: "log_cnt", type: "int8", table: label },
            { name: "is_called", type: "bool", table: label },
          ],
          rows: shapeOnly ? [] : [[sequence.lastValue, sequence.logCount ?? 0n, sequence.isCalled]],
        };
        return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
      }
      const view = state.findView(item.name);
      if (view && item.tablesample && !view.materialized) {
        throw pgError(
          "feature_not_supported",
          "TABLESAMPLE clause can only be applied to tables and materialized views",
          "0A000",
        );
      }
      if (view) {
        let rel: Relation;
        if (view.materialized) {
          // WITH NO DATA only needs the shape. PostgreSQL does not require a
          // referenced matview to be populated until the view is scanned.
          if (view.matColumns === null || (view.matRows === null && !env.allowUnpopulatedMatviews)) {
            throw pgError(
              "object_not_in_prerequisite_state",
              `materialized view "${view.name}" has not been populated`,
              "55000",
            );
          }
          rel = {
            columns: view.matColumns.map((c) => ({ name: c.name, type: c.type, table: label })),
            rows: shapeOnly ? [] : (view.matRows ?? []),
          };
        } else {
          const viewEnv: ExecEnv = {
            ctx: env.ctx,
            params: null,
            ctes: new Map(),
            outer: null,
            allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
            stmtCache: env.stmtCache,
            ...(shapeOnly ? { shapeOnly: true } : {}),
          };
          rel = executeSelectStmt(viewEnv, view.query);
          rel = {
            columns: rel.columns.map((c, i) => ({
              name: view.columns?.[i] ?? c.name,
              type: c.type,
              table: label,
            })),
            rows: rel.rows,
          };
        }
        return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
      }
      const resolved = state.resolveRelationSchema(item.name);
      if (resolved) {
        const cat = statementCatalogRelation(env, resolved.schema, resolved.name);
        if (cat) {
          const rel = shapeOnly ? { columns: cat.columns, rows: [] } : cat;
          return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
        }
      }
      throw pgError("undefined_table", `relation "${item.name.join(".")}" does not exist`, "42P01");
    }
    case "from_subquery": {
      const subEnv = childEnv(env, item.lateral ? scope : env.outer);
      const rel = executeSelectStmt(subEnv, item.query);
      const label = item.alias ?? "unnamed_subquery";
      return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
    }
    case "from_func":
      return materializeFunc(env, item, scope);
    case "from_join": {
      return joinSource(env, item, scope, where);
    }
    case "from_json_table": {
      const rel = shapeOnly
        ? { ...materializeJsonTable(env, { ...item, context: { type: "null_lit" } }, scope), rows: [] }
        : materializeJsonTable(env, item, scope ?? env.outer);
      const label = item.alias ?? "json_table";
      return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
    }
  }
}

function srfCallRelation(
  env: ExecEnv,
  call: Expr,
  scope: RowScope | null,
  alias: string | null,
  columnDefs?: SrfColumnDefs,
): Relation {
  if (call.type !== "func") {
    // e.g. FROM (expression) is not valid; parser shouldn't produce it
    throw pgError("syntax", "unexpected expression in FROM function position");
  }
  const bare =
    call.name.length === 1
      ? call.name[0]!
      : call.name.length === 2 && call.name[0] === "pg_catalog"
        ? call.name[1]!
        : call.name[call.name.length - 1]!;
  const evalScope = makeEvalScope(env, scope);
  const args = call.args.map((a) => evalExpr(env.ctx, evalScope, a));
  const boundUser = bindUserFunctionCall(env, call.name, args, call.argNames);
  if (boundUser) {
    const userFn = boundUser.fn;
    if (userFn.returnsSet || userFn.returnsTable) {
      return callSqlFunctionSet(env, userFn, boundUser.args);
    }
    const v = callSqlFunctionScalar(env, userFn, boundUser.args);
    // a function returning a composite type is a row of its attributes in FROM
    const attrs = env.ctx.compositeAttributes(v.t);
    if (attrs) {
      const values = v.v === null ? attrs.types.map(() => null) : (v.v as PgRecord).values;
      return {
        columns: attrs.names.map((name, i) => ({ name, type: attrs.types[i]!, table: null })),
        rows: [values.slice()],
      };
    }
    return { columns: [{ name: userFn.name, type: v.t === UNKNOWN ? "text" : v.t, table: null }], rows: [[v.v]] };
  }
  const srf = getSrfFunctions().get(bare);
  if (srf) {
    const res = srf(env.ctx, args, alias ?? bare, columnDefs);
    return {
      columns: res.columns.map((c) => ({ name: c.name, type: c.type, table: null })),
      rows: res.rows,
    };
  }
  // scalar builtin in FROM: one row, one column (a composite result is a row of its attributes)
  const v = evalExpr(env.ctx, evalScope, call);
  const attrs = env.ctx.compositeAttributes(v.t);
  if (attrs) {
    const values = v.v === null ? attrs.types.map(() => null) : (v.v as PgRecord).values;
    return {
      columns: attrs.names.map((name, i) => ({ name, type: attrs.types[i]!, table: null })),
      rows: [values.slice()],
    };
  }
  return { columns: [{ name: bare, type: v.t === UNKNOWN ? "text" : v.t, table: null }], rows: [[v.v]] };
}

function materializeFunc(env: ExecEnv, item: Extract<FromItem, { type: "from_func" }>, scope: RowScope | null): Source {
  const effScope = scope ?? env.outer;
  let rel: Relation;
  if (item.rowsFrom) {
    const parts = item.rowsFrom.map((c) => srfCallRelation(env, c, effScope, null));
    const maxLen = Math.max(0, ...parts.map((p) => p.rows.length));
    const columns = parts.flatMap((p) => p.columns);
    const rows: Datum[][] = [];
    for (let i = 0; i < maxLen; i++) {
      const row: Datum[] = [];
      for (const p of parts) {
        for (let c = 0; c < p.columns.length; c++) {
          row.push(p.rows[i]?.[c] ?? null);
        }
      }
      rows.push(row);
    }
    rel = { columns, rows };
  } else {
    const columnDefs =
      item.colAliases && item.colTypes
        ? item.colAliases.map((name, i) => ({
            name,
            column: resolveTypeName(env.ctx.state, item.colTypes![i]!).column,
          }))
        : undefined;
    const names = new Set<string>();
    for (const def of columnDefs ?? []) {
      if (names.has(def.name)) {
        throw pgError("duplicate_column", `column name "${def.name}" specified more than once`, "42701");
      }
      names.add(def.name);
    }
    rel = srfCallRelation(env, item.call, effScope, item.alias, columnDefs);
  }
  if (!item.rowsFrom && !item.withOrdinality && rel.columns.length === 1 && rel.columns[0]!.type !== "record") {
    // `FROM jsonb_array_elements(x) AS e`: `e` on its own is the value, not a one-field record
    rel = { columns: [{ ...rel.columns[0]!, scalarFunction: true }], rows: rel.rows };
  }
  if (item.withOrdinality) {
    rel = {
      columns: [...rel.columns, { name: "ordinality", type: "int8", table: null }],
      rows: rel.rows.map((r, i) => [...r, BigInt(i + 1)]),
    };
  }
  const label =
    item.alias ?? (item.call.type === "func" ? item.call.name[item.call.name.length - 1]! : "unnamed_function");
  return { rel: renameWithAliases(rel, label, item.colAliases, label), rangeVars: new Set([label]) };
}

function isLateralItem(item: FromItem): boolean {
  switch (item.type) {
    case "from_subquery":
      return item.lateral;
    case "from_func":
    case "from_json_table":
      return true; // functions in FROM may implicitly reference earlier items
    case "from_join":
      return isLateralItem(item.left) || isLateralItem(item.right);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// predicate pushdown (#897)
// ---------------------------------------------------------------------------

/**
 * Which of `sources` a conjunct reads, when it reads exactly one of them: every column it names
 * resolves in that source alone, and anything else it names is an outer (correlated) column, a
 * parameter or a constant. Null when it reads several, none, or holds anything that cannot be
 * evaluated against one source's rows on its own (subqueries, `*`, aggregates, volatile calls).
 */
function soleSourceOf(env: ExecEnv, conj: Expr, sources: Source[]): number | null {
  const refs = keyColumnRefs(conj);
  if (!refs || refs.length === 0) return null;
  if (mayBeVolatile(env.ctx.state, conj)) return null;
  const probes = sources.map(
    (s) =>
      new RowScope(
        s.rel.columns,
        s.rel.columns.map(() => null),
        null,
        s.rangeVars,
      ),
  );
  let sole: number | null = null;
  for (const parts of refs) {
    let hit: number | null = null;
    for (let k = 0; k < sources.length; k++) {
      let found: boolean;
      try {
        found = probes[k]!.lookup(parts) !== undefined;
      } catch {
        return null; // ambiguous within one source
      }
      if (!found) continue;
      if (hit !== null) return null; // the same name in two sources
      hit = k;
    }
    if (hit === null) {
      // an outer column, unless it names one of these range variables (a column that is not there)
      const qualifier = parts.length >= 2 ? parts[parts.length - 2]! : parts[0]!;
      if (sources.some((s) => s.rangeVars.has(qualifier))) return null;
      continue;
    }
    if (sole !== null && sole !== hit) return null;
    sole = hit;
  }
  return sole;
}

/**
 * Keep only the rows of `src` that pass every conjunct, which read nothing but `src` (and outer
 * columns): a hash lookup on a memoized catalog when one is an equality, else one pass. Only a
 * pre-filter (the caller still applies the whole predicate to the joined rows), so if a conjunct
 * fails on a row the joined rows might never have reached, the source is left as it was and the
 * statement raises whatever it raised before.
 */
function prefilterSource(env: ExecEnv, src: Source, conjs: Expr[], kind: string): Source {
  if (conjs.length === 0 || src.rel.rows.length === 0) return src;
  const pred = conjs.reduce((acc, c) => ({ type: "binop", op: "and", left: acc, right: c }) as Expr);
  const { columns, rows } = src.rel;
  try {
    const candidates = catalogKeyCandidates(env, pred, columns, src.rangeVars, rows) ?? rows;
    const kept = candidates.filter((row) =>
      evalPredicate(env, new RowScope(columns, row, env.outer, src.rangeVars), pred, undefined, kind),
    );
    return { rel: { columns, rows: kept }, rangeVars: src.rangeVars };
  } catch {
    return src;
  }
}

/**
 * Push conjuncts that read one source down to that source before the sources are paired, so a join
 * pairs filtered inputs instead of filtering the product. `allowed[k]` is false for the
 * null-extended side of an outer join, whose rows must not be removed before matching.
 */
function pushDownConjuncts(env: ExecEnv, sources: Source[], conjs: Expr[], allowed: boolean[], kind: string): Source[] {
  if (conjs.length === 0 || sources.some((s) => s.rel.rows.length === 0)) return sources;
  const perSource: Expr[][] = sources.map(() => []);
  for (const c of conjs) {
    const k = soleSourceOf(env, c, sources);
    if (k !== null && allowed[k]) perSource[k]!.push(c);
  }
  return sources.map((s, k) => prefilterSource(env, s, perSource[k]!, kind));
}

/** The range variable names a FROM item introduces (its alias, else its table or function name). */
function fromItemLabels(item: FromItem, out: Set<string> = new Set()): Set<string> {
  switch (item.type) {
    case "from_table":
      out.add(item.alias ?? item.name[item.name.length - 1]!);
      break;
    case "from_subquery":
      out.add(item.alias ?? "unnamed_subquery");
      break;
    case "from_func":
      out.add(
        item.alias ?? (item.call.type === "func" ? item.call.name[item.call.name.length - 1]! : "unnamed_function"),
      );
      break;
    case "from_json_table":
      out.add(item.alias ?? "json_table");
      break;
    case "from_join":
      fromItemLabels(item.left, out);
      fromItemLabels(item.right, out);
      if (item.usingAlias) out.add(item.usingAlias);
      break;
  }
  return out;
}

/**
 * Before a LATERAL item runs once per row of `left`, drop the rows of `left` that a conjunct reading
 * only `left` (and outer columns) rejects (#960). PostgreSQL pushes such a qual down to the scan of
 * the left relation, so it also guards the lateral call: `WHERE jsonb_typeof(r.v) = 'array'` keeps
 * `jsonb_array_elements(r.v)` from ever seeing an object. Only a pre-filter, like
 * {@link prefilterSource}: the caller still applies the whole predicate afterwards, so conjuncts
 * naming the lateral side (or any item still to come, `later`) stay where they were, and a
 * conjunct that fails on a row leaves `left` as it was. The caller passes only conjuncts that are
 * safe to apply to `left`: its side of the join is never the null-extended one.
 */
function prefilterLateralLeft(env: ExecEnv, left: Source, conjs: Expr[], later: ReadonlySet<string>): Source {
  if (conjs.length === 0 || left.rel.rows.length === 0) return left;
  const pushable = conjs.filter((c) => {
    if (soleSourceOf(env, c, [left]) !== 0) return false;
    const refs = keyColumnRefs(c) ?? [];
    return !refs.some((parts) => parts.length >= 2 && later.has(parts[parts.length - 2]!));
  });
  return prefilterSource(env, left, pushable, "WHERE");
}

function joinSource(
  env: ExecEnv,
  join: Extract<FromItem, { type: "from_join" }>,
  scope: RowScope | null,
  where: Expr | null = null,
): Source {
  let left = materializeItem(env, join.left, scope);

  let usingCols: string[] | null = join.using;
  const kind = join.kind;

  const rightIsLateral = isLateralItem(join.right);
  const buildRight = (leftScope: RowScope | null): Source => materializeItem(env, join.right, leftScope ?? scope);

  // natural join: common visible column names
  let right: Source | null = null;
  if (!rightIsLateral) right = buildRight(null);
  if (join.natural) {
    const r = right ?? buildRight(null);
    const leftNames = new Set(left.rel.columns.filter((c) => !c.hidden).map((c) => c.name));
    usingCols = r.rel.columns.filter((c) => !c.hidden && leftNames.has(c.name)).map((c) => c.name);
    right = r;
  }

  if (rightIsLateral && (kind === "right" || kind === "full")) {
    throw pgError("syntax", `LATERAL is not allowed on the right side of a ${kind.toUpperCase()} JOIN`, "42601");
  }

  const rangeVars = new Set([...left.rangeVars, ...(right ? right.rangeVars : [])]);
  if (join.usingAlias) rangeVars.add(join.usingAlias);

  const combine = (rightSrc: Source): Relation =>
    combineJoin(env, kind, left.rel, rightSrc.rel, join.on, usingCols, join.usingAlias, rangeVars);

  if (!rightIsLateral) {
    let r = right ?? buildRight(null);
    for (const rv of r.rangeVars) rangeVars.add(rv);
    if (!usingCols?.length && !join.natural && !join.usingAlias) {
      // ON conjuncts may filter the side whose unmatched rows are dropped; WHERE conjuncts the side
      // whose rows are never null-extended. An inner join is both for both sides.
      const onLeft = kind === "inner" || kind === "right";
      const onRight = kind === "inner" || kind === "left";
      const whereLeft = kind === "inner" || kind === "cross" || kind === "left";
      const whereRight = kind === "inner" || kind === "cross" || kind === "right";
      if (join.on && (onLeft || onRight)) {
        [left, r] = pushDownConjuncts(env, [left, r], conjunctions(join.on), [onLeft, onRight], "ON") as [
          Source,
          Source,
        ];
      }
      if (where && (whereLeft || whereRight)) {
        [left, r] = pushDownConjuncts(env, [left, r], conjunctions(where), [whereLeft, whereRight], "WHERE") as [
          Source,
          Source,
        ];
      }
    }
    return { rel: combine(r), rangeVars };
  }

  // lateral: evaluate the right side per left row. A WHERE conjunct that reads only the left side
  // filters it first (its rows are never null-extended); so does an ON one of an inner join.
  {
    const later = fromItemLabels(join.right);
    if (join.on && kind === "inner") left = prefilterLateralLeft(env, left, conjunctions(join.on), later);
    if (where && (kind === "inner" || kind === "cross" || kind === "left")) {
      left = prefilterLateralLeft(env, left, conjunctions(where), later);
    }
  }
  let outColumns: Relation["columns"] | null = null;
  const rows: Datum[][] = [];
  let rvs: Set<string> | null = null;
  for (const lrow of left.rel.rows) {
    const lscope = new RowScope(left.rel.columns, lrow, env.outer, left.rangeVars);
    const r = buildRight(lscope);
    if (rvs === null) {
      rvs = r.rangeVars;
      for (const rv of r.rangeVars) rangeVars.add(rv);
    }
    const single: Relation = { columns: left.rel.columns, rows: [lrow] };
    const combined = combineJoin(env, kind, single, r.rel, join.on, usingCols, join.usingAlias, rangeVars);
    if (outColumns === null) outColumns = combined.columns;
    rows.push(...combined.rows);
  }
  if (outColumns === null) {
    // zero left rows: build the right shape once to know the columns
    const r = buildRight(
      new RowScope(
        left.rel.columns,
        left.rel.columns.map(() => null),
        env.outer,
        left.rangeVars,
      ),
    );
    for (const rv of r.rangeVars) rangeVars.add(rv);
    const combined = combineJoin(
      env,
      kind,
      { columns: left.rel.columns, rows: [] },
      r.rel,
      join.on,
      usingCols,
      join.usingAlias,
      rangeVars,
    );
    outColumns = combined.columns;
  }
  return { rel: { columns: outColumns, rows }, rangeVars };
}

/** Collect every colref in an expression subtree (descends into subqueries). */
function collectColrefs(node: unknown, out: ColumnRef[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectColrefs(item, out);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  if (rec.type === "colref") {
    out.push(node as ColumnRef);
    return;
  }
  for (const value of Object.values(rec)) collectColrefs(value, out);
}

type JoinSide = "left" | "right" | "none" | "mixed";

function joinSideOf(expr: Expr, left: Relation, right: Relation): JoinSide {
  const refs: ColumnRef[] = [];
  collectColrefs(expr, refs);
  let side: JoinSide = "none";
  const fold = (s: "left" | "right" | "mixed"): void => {
    if (side === "none") side = s;
    else if (side !== s) side = "mixed";
  };
  for (const ref of refs) {
    const alias = ref.parts.length >= 2 ? ref.parts[ref.parts.length - 2]! : null;
    const name = ref.parts[ref.parts.length - 1]!;
    const inLeft = alias
      ? left.columns.some((c) => c.table === alias)
      : left.columns.some((c) => !c.hidden && c.name === name);
    const inRight = alias
      ? right.columns.some((c) => c.table === alias)
      : right.columns.some((c) => !c.hidden && c.name === name);
    if (inLeft && !inRight) fold("left");
    else if (inRight && !inLeft) fold("right");
    else fold("mixed");
  }
  return side;
}

/**
 * PostgreSQL only executes FULL JOIN with merge/hash-joinable conditions:
 * a constant condition, or at least one top-level AND conjunct that is an
 * equality between a left-only and a right-only expression.
 */
function checkFullJoinCondition(on: Expr, left: Relation, right: Relation): void {
  const conjuncts: Expr[] = [];
  const split = (e: Expr): void => {
    if (e.type === "binop" && e.op === "and") {
      split(e.left);
      split(e.right);
      return;
    }
    conjuncts.push(e);
  };
  split(on);
  let anyRefs = false;
  for (const c of conjuncts) {
    const refs: ColumnRef[] = [];
    collectColrefs(c, refs);
    if (refs.length > 0) anyRefs = true;
    if (c.type !== "binop" || c.op !== "=") continue;
    const ls = joinSideOf(c.left, left, right);
    const rs = joinSideOf(c.right, left, right);
    if ((ls === "left" && rs === "right") || (ls === "right" && rs === "left")) return;
  }
  if (!anyRefs) return;
  throw pgError(
    "unsupported",
    "FULL JOIN is only supported with merge-joinable or hash-joinable join conditions",
    "0A000",
  );
}

export function extractOnEquijoinKeys(
  on: Expr,
  left: Relation,
  right: Relation,
): { leftIdxs: number[]; rightIdxs: number[] } | null {
  const leftIdxs: number[] = [];
  const rightIdxs: number[] = [];
  for (const part of conjunctions(on)) {
    if (part.type !== "binop" || part.op !== "=") continue;
    const ls = joinSideOf(part.left, left, right);
    const rs = joinSideOf(part.right, left, right);
    let leftExpr: Expr;
    let rightExpr: Expr;
    if (ls === "left" && rs === "right") {
      leftExpr = part.left;
      rightExpr = part.right;
    } else if (ls === "right" && rs === "left") {
      leftExpr = part.right;
      rightExpr = part.left;
    } else {
      continue;
    }
    if (leftExpr.type !== "colref" || rightExpr.type !== "colref") continue;
    const li = resolveColIdx(left.columns, leftExpr.parts);
    const ri = resolveColIdx(right.columns, rightExpr.parts);
    if (li === null || ri === null) continue;
    leftIdxs.push(li);
    rightIdxs.push(ri);
  }
  if (leftIdxs.length === 0) return null;
  return { leftIdxs, rightIdxs };
}

function combineJoin(
  env: ExecEnv,
  kind: "inner" | "left" | "right" | "full" | "cross",
  left: Relation,
  right: Relation,
  on: Expr | null,
  using: string[] | null,
  usingAlias: string | null,
  rangeVars: Set<string>,
  equijoinOverride: { leftIdxs: number[]; rightIdxs: number[] } | null = null,
): Relation {
  const ctx = env.ctx;
  if (kind === "full" && on !== null) checkFullJoinCondition(on, left, right);
  let columns: Relation["columns"];
  let usingLeftIdx: number[] = [];
  let usingRightIdx: number[] = [];

  if (using && using.length > 0) {
    usingLeftIdx = using.map((u) => {
      const i = left.columns.findIndex((c) => !c.hidden && c.name === u);
      if (i === -1) {
        throw pgError(
          "undefined_column",
          `column "${u}" specified in USING clause does not exist in left table`,
          "42703",
        );
      }
      return i;
    });
    usingRightIdx = using.map((u) => {
      const i = right.columns.findIndex((c) => !c.hidden && c.name === u);
      if (i === -1) {
        throw pgError(
          "undefined_column",
          `column "${u}" specified in USING clause does not exist in right table`,
          "42703",
        );
      }
      return i;
    });
    const merged = using.map((u, k) => {
      const lt = left.columns[usingLeftIdx[k]!]!.type;
      const rt = right.columns[usingRightIdx[k]!]!.type;
      const t = unifyTypes(lt, rt);
      if (t === null) {
        throw pgError("datatype_mismatch", `JOIN/USING types ${lt} and ${rt} cannot be matched`, "42804");
      }
      return { name: u, type: t, table: usingAlias, hidden: false };
    });
    const usingSet = new Set(using);
    columns = [
      ...merged,
      ...left.columns.map((c) => ({ ...c, hidden: c.hidden || usingSet.has(c.name) })),
      ...right.columns.map((c) => ({ ...c, hidden: c.hidden || usingSet.has(c.name) })),
    ];
  } else {
    columns = [...left.columns, ...right.columns];
  }

  const mergedCount = using?.length ?? 0;
  const rows: Datum[][] = [];
  const rightMatched: boolean[] = new Array(right.rows.length).fill(false);

  const emit = (lrow: Datum[] | null, rrow: Datum[] | null) => {
    const row: Datum[] = [];
    for (let k = 0; k < mergedCount; k++) {
      const lv = lrow?.[usingLeftIdx[k]!] ?? null;
      const rv = rrow?.[usingRightIdx[k]!] ?? null;
      row.push(lrow !== null ? lv : rv);
    }
    for (let i = 0; i < left.columns.length; i++) row.push(lrow?.[i] ?? null);
    for (let i = 0; i < right.columns.length; i++) row.push(rrow?.[i] ?? null);
    rows.push(row);
  };

  let hashLeftIdxs: number[] = [];
  let hashRightIdxs: number[] = [];
  let hashKeyTypes: TypeId[] = [];

  if (equijoinOverride) {
    hashLeftIdxs = equijoinOverride.leftIdxs;
    hashRightIdxs = equijoinOverride.rightIdxs;
    hashKeyTypes = hashLeftIdxs.map((li, k) => {
      const lt = left.columns[li]!.type;
      const rt = right.columns[hashRightIdxs[k]!]!.type;
      const t = unifyTypes(lt, rt);
      if (t === null) {
        throw pgError("datatype_mismatch", `JOIN types ${lt} and ${rt} cannot be matched`, "42804");
      }
      return t;
    });
  } else if (using && using.length > 0) {
    hashLeftIdxs = usingLeftIdx;
    hashRightIdxs = usingRightIdx;
    hashKeyTypes = columns.slice(0, mergedCount).map((c) => c.type);
  } else if (on !== null && kind !== "cross") {
    const extracted = extractOnEquijoinKeys(on, left, right);
    if (extracted) {
      hashLeftIdxs = extracted.leftIdxs;
      hashRightIdxs = extracted.rightIdxs;
      hashKeyTypes = hashLeftIdxs.map((li, k) => {
        const lt = left.columns[li]!.type;
        const rt = right.columns[extracted.rightIdxs[k]!]!.type;
        const t = unifyTypes(lt, rt);
        if (t === null) {
          throw pgError("datatype_mismatch", `JOIN types ${lt} and ${rt} cannot be matched`, "42804");
        }
        return t;
      });
    }
  }

  const matchRows = (lrow: Datum[], rrow: Datum[]): boolean => {
    if (using && using.length > 0) {
      const leftTypes = hashLeftIdxs.map((i) => left.columns[i]!.type);
      const rightTypes = hashRightIdxs.map((i) => right.columns[i]!.type);
      return rowsMatchEqKeys(ctx, lrow, rrow, hashLeftIdxs, hashRightIdxs, leftTypes, rightTypes, hashKeyTypes);
    }
    if (on === null) return true; // cross join
    const row: Datum[] = [];
    for (let k = 0; k < mergedCount; k++) row.push(null);
    for (let i = 0; i < left.columns.length; i++) row.push(lrow[i] ?? null);
    for (let i = 0; i < right.columns.length; i++) row.push(rrow[i] ?? null);
    const jscope = new RowScope(columns, row, env.outer, rangeVars);
    return evalPredicate(env, jscope, on, undefined, "ON");
  };

  const useHashJoin = kind !== "cross" && hashLeftIdxs.length > 0;

  if (useHashJoin) {
    const leftTypes = hashLeftIdxs.map((i) => left.columns[i]!.type);
    const rightTypes = hashRightIdxs.map((i) => right.columns[i]!.type);
    const buckets = new Map<string, number[]>();
    for (let ri = 0; ri < right.rows.length; ri++) {
      const key = joinKeyFromRow(right.rows[ri]!, hashRightIdxs, rightTypes, hashKeyTypes, ctx);
      if (key === null) continue;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(ri);
      else buckets.set(key, [ri]);
    }
    for (const lrow of left.rows) {
      let matched = false;
      const key = joinKeyFromRow(lrow, hashLeftIdxs, leftTypes, hashKeyTypes, ctx);
      const candidates = key === null ? [] : (buckets.get(key) ?? []);
      for (const ri of candidates) {
        const rrow = right.rows[ri]!;
        if (!matchRows(lrow, rrow)) continue;
        matched = true;
        rightMatched[ri] = true;
        emit(lrow, rrow);
      }
      if (!matched && (kind === "left" || kind === "full")) {
        emit(lrow, null);
      }
    }
  } else {
    for (const lrow of left.rows) {
      let matched = false;
      for (let ri = 0; ri < right.rows.length; ri++) {
        const rrow = right.rows[ri]!;
        if (matchRows(lrow, rrow)) {
          matched = true;
          rightMatched[ri] = true;
          emit(lrow, rrow);
        }
      }
      if (!matched && (kind === "left" || kind === "full")) {
        emit(lrow, null);
      }
    }
  }
  if (kind === "right" || kind === "full") {
    for (let ri = 0; ri < right.rows.length; ri++) {
      if (!rightMatched[ri]) emit(null, right.rows[ri]!);
    }
  }
  return { columns, rows };
}

export function buildFrom(env: ExecEnv, items: FromItem[], where: Expr | null = null): Source {
  if (items.length === 0) {
    return { rel: { columns: [], rows: [[]] }, rangeVars: new Set() };
  }
  if (items.length === 1) return materializeItem(env, items[0]!, env.outer, false, where);
  // a comma list without LATERAL is an inner join of every item: WHERE conjuncts that read one item
  // filter it before it is paired with the others (#897)
  const pushed =
    where && !items.some(isLateralItem)
      ? (() => {
          const sources = items.map((item) => materializeItem(env, item, env.outer));
          return pushDownConjuncts(
            env,
            sources,
            conjunctions(where),
            sources.map(() => true),
            "WHERE",
          );
        })()
      : null;
  let acc: Source | null = null;
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (acc === null) {
      acc = pushed?.[index] ?? materializeItem(env, item, env.outer);
      continue;
    }
    if (isLateralItem(item)) {
      // per-row evaluation with the accumulated columns in scope. A WHERE conjunct that reads only
      // the items before this one filters them first, so it guards the lateral call (#960).
      if (where) {
        const later = new Set<string>();
        for (const rest of items.slice(index)) fromItemLabels(rest, later);
        acc = prefilterLateralLeft(env, acc, conjunctions(where), later);
      }
      const accRel: Relation = acc.rel;
      const accVars: Set<string> = acc.rangeVars;
      let cols: Relation["columns"] | null = null;
      const rows: Datum[][] = [];
      let vars: Set<string> = accVars;
      for (const lrow of accRel.rows) {
        const lscope = new RowScope(accRel.columns, lrow, env.outer, accVars);
        const src = materializeItem(env, item, lscope);
        vars = new Set([...accVars, ...src.rangeVars]);
        if (cols === null) cols = [...accRel.columns, ...src.rel.columns];
        for (const rrow of src.rel.rows) {
          rows.push([...lrow, ...rrow]);
        }
      }
      if (cols === null) {
        const probe = materializeItem(
          env,
          item,
          new RowScope(
            accRel.columns,
            accRel.columns.map(() => null),
            env.outer,
            accVars,
          ),
        );
        cols = [...accRel.columns, ...probe.rel.columns];
        vars = new Set([...accVars, ...probe.rangeVars]);
      }
      acc = { rel: { columns: cols, rows }, rangeVars: vars };
    } else {
      const accRel: Relation = acc.rel;
      const accVars: Set<string> = acc.rangeVars;
      const src = pushed?.[index] ?? materializeItem(env, item, env.outer);
      const rangeVars = new Set([...accVars, ...src.rangeVars]);
      const eq = where ? extractOnEquijoinKeys(where, accRel, src.rel) : null;
      if (eq) {
        acc = {
          rel: combineJoin(env, "inner", accRel, src.rel, null, null, null, rangeVars, eq),
          rangeVars,
        };
      } else {
        const cols = [...accRel.columns, ...src.rel.columns];
        const rows: Datum[][] = [];
        for (const lrow of accRel.rows) {
          for (const rrow of src.rel.rows) {
            rows.push([...lrow, ...rrow]);
          }
        }
        acc = { rel: { columns: cols, rows }, rangeVars };
      }
    }
  }
  return acc!;
}

// ---------------------------------------------------------------------------
// aggregate / grouping machinery
// ---------------------------------------------------------------------------

interface AggCollector {
  aggs: FuncCall[];
  windows: FuncCall[];
  groupings: Expr[];
}

function exprHasAggregateCall(e: Expr | null | undefined): boolean {
  const collector: AggCollector = { aggs: [], windows: [], groupings: [] };
  collectCalls(e, collector);
  return collector.aggs.length > 0;
}

function collectCalls(e: Expr | null | undefined, out: AggCollector): void {
  if (!e || typeof e !== "object") return;
  if (e.type === "subquery_expr") return; // separate query level
  if (e.type === "func") {
    const name = e.name[e.name.length - 1]!;
    if (e.over) {
      if (!out.windows.includes(e)) out.windows.push(e);
      // window args/spec may contain aggregates
      for (const a of e.args) collectCalls(a, out);
      if (e.filter) collectCalls(e.filter, out);
      for (const p of e.over.partitionBy ?? []) collectCalls(p, out);
      for (const ob of e.over.orderBy ?? []) collectCalls(ob.expr, out);
      return;
    }
    if (isAggregateName(name)) {
      if (!out.aggs.includes(e)) out.aggs.push(e);
      // do not descend into aggregate arguments
      if (e.filter) collectCalls(e.filter, out);
      return;
    }
  }
  if (e.type === "grouping_func") {
    out.groupings.push(e);
    return;
  }
  for (const value of Object.values(e as unknown as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      for (const v of value) {
        if (v && typeof v === "object" && "type" in (v as object)) collectCalls(v as Expr, out);
        else if (v && typeof v === "object") {
          // OrderByItem / when-then pairs etc.
          for (const inner of Object.values(v as Record<string, unknown>)) {
            if (inner && typeof inner === "object" && "type" in (inner as object)) collectCalls(inner as Expr, out);
          }
        }
      }
    } else if (value && typeof value === "object" && "type" in (value as object)) {
      collectCalls(value as Expr, out);
    }
  }
}

/** expand GROUP BY items into grouping sets (lists of key expressions) */
function expandGroupItems(
  items: GroupItem[],
  targets: SelectTarget[],
  canResolve: (parts: string[]) => boolean,
): Expr[][] {
  const resolveExpr = (e: Expr): Expr => {
    if (e.type === "number_lit" && /^\d+$/.test(e.raw)) {
      const k = Number(e.raw);
      const t = targets[k - 1];
      if (!t || t.expr.type === "star") {
        throw pgError("invalid_column_reference", `GROUP BY position ${k} is not in select list`, "42P10");
      }
      return t.expr;
    }
    if (e.type === "colref" && e.parts.length === 1 && !canResolve(e.parts)) {
      const alias = e.parts[0]!;
      const matches = targets.filter((t) => t.alias === alias);
      if (matches.length === 1) return matches[0]!.expr;
      if (matches.length > 1) {
        throw pgError("ambiguous_column", `column reference "${alias}" is ambiguous`, "42702");
      }
    }
    return e;
  };

  const setsOfItem = (item: GroupItem): Expr[][] => {
    switch (item.kind) {
      case "expr":
        return [[resolveExpr(item.expr)]];
      case "empty":
        return [[]];
      case "rollup": {
        const lists = item.items.map((group) => group.map(resolveExpr));
        const out: Expr[][] = [];
        for (let k = lists.length; k >= 0; k--) {
          out.push(lists.slice(0, k).flat());
        }
        return out;
      }
      case "cube": {
        const lists = item.items.map((group) => group.map(resolveExpr));
        const out: Expr[][] = [];
        const n = lists.length;
        for (let mask = (1 << n) - 1; mask >= 0; mask--) {
          const set: Expr[] = [];
          for (let i = 0; i < n; i++) {
            if (mask & (1 << (n - 1 - i))) set.push(...lists[i]!);
          }
          out.push(set);
        }
        return out;
      }
      case "grouping_sets": {
        const out: Expr[][] = [];
        for (const sub of item.sets) {
          // each element of GROUPING SETS is itself a list of group items
          let subSets: Expr[][] = [[]];
          for (const gi of sub) {
            const s = setsOfItem(gi);
            const next: Expr[][] = [];
            for (const a of subSets) {
              for (const b of s) next.push([...a, ...b]);
            }
            subSets = next;
          }
          out.push(...subSets);
        }
        return out;
      }
    }
  };

  // multiple top-level items combine via cartesian product
  let sets: Expr[][] = [[]];
  for (const item of items) {
    const s = setsOfItem(item);
    const next: Expr[][] = [];
    for (const a of sets) {
      for (const b of s) next.push([...a, ...b]);
    }
    sets = next;
  }
  return sets;
}

interface GroupExprDef {
  expr: Expr;
  /** resolved source column index for plain column references */
  colIdx: number | null;
  /** a column functionally dependent on a grouped primary key, not itself a GROUP BY item */
  dependent?: boolean;
}

/**
 * Source columns functionally dependent on the GROUP BY: every column of a table whose whole
 * primary key is grouped on in every grouping set. Only a base table's primary key counts, not a
 * unique constraint, a view or a subquery, as in PostgreSQL.
 */
function primaryKeyDependentColumns(
  env: ExecEnv,
  from: readonly FromItem[],
  columns: Relation["columns"],
  sets: readonly Expr[][],
): number[] {
  const out: number[] = [];
  const grouped = (idx: number) =>
    sets.every((set) => set.some((e) => e.type === "colref" && resolveColIdx(columns, e.parts) === idx));
  const visit = (item: FromItem): void => {
    if (item.type === "from_join") {
      visit(item.left);
      visit(item.right);
      return;
    }
    if (item.type !== "from_table" || item.colAliases?.length) return;
    if (item.name.length === 1 && env.ctes.has(item.name[0]!)) return;
    const pk = env.ctx.state.findTable(item.name)?.constraints.find((c) => c.kind === "primary_key");
    if (!pk) return;
    const alias = item.alias ?? item.name[item.name.length - 1]!;
    const keyIdx = pk.columns.map((name) => columns.findIndex((c) => c.table === alias && c.name === name));
    if (!keyIdx.every((idx) => idx !== -1 && grouped(idx))) return;
    columns.forEach((c, idx) => {
      if (c.table === alias && !c.system) out.push(idx);
    });
  };
  for (const item of from) visit(item);
  return out;
}

function resolveColIdx(columns: Relation["columns"], parts: string[]): number | null {
  if (parts.length === 1) {
    const name = parts[0]!;
    let found = -1;
    for (let i = 0; i < columns.length; i++) {
      const c = columns[i]!;
      if ((!c.hidden || c.system) && c.name === name) {
        if (found !== -1) return null;
        found = i;
      }
    }
    return found === -1 ? null : found;
  }
  const table = parts[parts.length - 2]!;
  const name = parts[parts.length - 1]!;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i]!;
    if (c.table === table && c.name === name) return i;
  }
  return null;
}

function groupDefMatches(def: GroupExprDef, e: Expr, columns: Relation["columns"]): boolean {
  if (def.colIdx !== null && e.type === "colref") {
    return resolveColIdx(columns, e.parts) === def.colIdx;
  }
  return exprEq(def.expr, e);
}

function groupingErrorForColref(parts: string[], columns: Relation["columns"]): never {
  const idx = resolveColIdx(columns, parts);
  let label: string;
  if (idx !== null) {
    const c = columns[idx]!;
    label = c.table ? `${c.table}.${c.name}` : c.name;
  } else {
    label = parts.join(".");
  }
  throw pgError(
    "grouping_error",
    `column "${label}" must appear in the GROUP BY clause or be used in an aggregate function`,
    "42803",
  );
}

function isGroupingExpr(e: Expr, groupDefs: GroupExprDef[], columns: Relation["columns"]): boolean {
  return groupDefs.some((d) => groupDefMatches(d, e, columns));
}

/** reject bare source columns outside GROUP BY / aggregates before execution */
function validateGroupedExpr(
  e: Expr | null | undefined,
  groupDefs: GroupExprDef[],
  columns: Relation["columns"],
  inAgg: boolean,
): void {
  if (!e || typeof e !== "object") return;
  if (e.type === "subquery_expr") return;

  if (!inAgg && isGroupingExpr(e, groupDefs, columns)) return;

  switch (e.type) {
    case "null_lit":
    case "string_lit":
    case "number_lit":
    case "bool_lit":
    case "bitstring_lit":
    case "param":
    case "default_expr":
      return;
    case "colref":
      if (!inAgg) {
        if (resolveColIdx(columns, e.parts) === null) return;
        groupingErrorForColref(e.parts, columns);
      }
      return;
    case "grouping_func":
      for (const a of e.args) validateGroupedExpr(a, groupDefs, columns, inAgg);
      return;
    case "func": {
      const name = e.name[e.name.length - 1]!;
      if (e.over) {
        for (const a of e.args) validateGroupedExpr(a, groupDefs, columns, false);
        if (e.filter) validateGroupedExpr(e.filter, groupDefs, columns, false);
        for (const p of e.over.partitionBy ?? []) validateGroupedExpr(p, groupDefs, columns, false);
        for (const ob of e.over.orderBy ?? []) validateGroupedExpr(ob.expr, groupDefs, columns, false);
        return;
      }
      if (isAggregateName(name)) {
        for (const a of e.args) validateGroupedExpr(a, groupDefs, columns, true);
        if (e.filter) validateGroupedExpr(e.filter, groupDefs, columns, true);
        for (const ob of e.orderBy ?? []) validateGroupedExpr(ob.expr, groupDefs, columns, true);
        return;
      }
      for (const a of e.args) validateGroupedExpr(a, groupDefs, columns, inAgg);
      if (e.filter) validateGroupedExpr(e.filter, groupDefs, columns, inAgg);
      for (const ob of e.orderBy ?? []) validateGroupedExpr(ob.expr, groupDefs, columns, inAgg);
      return;
    }
    case "binop":
      validateGroupedExpr(e.left, groupDefs, columns, inAgg);
      validateGroupedExpr(e.right, groupDefs, columns, inAgg);
      return;
    case "unop":
      validateGroupedExpr(e.operand, groupDefs, columns, inAgg);
      return;
    case "cast":
      validateGroupedExpr(e.expr, groupDefs, columns, inAgg);
      return;
    case "collate":
      validateGroupedExpr(e.expr, groupDefs, columns, inAgg);
      return;
    case "case": {
      if (e.operand) validateGroupedExpr(e.operand, groupDefs, columns, inAgg);
      for (const w of e.whens) {
        validateGroupedExpr(w.when, groupDefs, columns, inAgg);
        validateGroupedExpr(w.then, groupDefs, columns, inAgg);
      }
      if (e.elseExpr) validateGroupedExpr(e.elseExpr, groupDefs, columns, inAgg);
      return;
    }
    case "in_expr":
      validateGroupedExpr(e.left, groupDefs, columns, inAgg);
      if (e.list) {
        for (const r of e.list) validateGroupedExpr(r, groupDefs, columns, inAgg);
      }
      return;
    case "between":
      validateGroupedExpr(e.left, groupDefs, columns, inAgg);
      validateGroupedExpr(e.low, groupDefs, columns, inAgg);
      validateGroupedExpr(e.high, groupDefs, columns, inAgg);
      return;
    case "is_null":
    case "bool_test":
      validateGroupedExpr(e.expr, groupDefs, columns, inAgg);
      return;
    case "is_distinct":
      validateGroupedExpr(e.left, groupDefs, columns, inAgg);
      validateGroupedExpr(e.right, groupDefs, columns, inAgg);
      return;
    case "row":
      for (const el of e.items) validateGroupedExpr(el, groupDefs, columns, inAgg);
      return;
    case "array_ctor":
      for (const el of e.items) validateGroupedExpr(el, groupDefs, columns, inAgg);
      return;
    case "array_query":
      return;
    case "subscript":
      validateGroupedExpr(e.base, groupDefs, columns, inAgg);
      for (const idx of e.indexes) {
        if (idx.lower) validateGroupedExpr(idx.lower, groupDefs, columns, inAgg);
        if (idx.upper) validateGroupedExpr(idx.upper, groupDefs, columns, inAgg);
      }
      return;
    case "field_select":
      validateGroupedExpr(e.base, groupDefs, columns, inAgg);
      return;
    case "at_time_zone":
      validateGroupedExpr(e.expr, groupDefs, columns, inAgg);
      validateGroupedExpr(e.zone, groupDefs, columns, inAgg);
      return;
    case "like":
      validateGroupedExpr(e.left, groupDefs, columns, inAgg);
      validateGroupedExpr(e.pattern, groupDefs, columns, inAgg);
      if (e.escape) validateGroupedExpr(e.escape, groupDefs, columns, inAgg);
      return;
    case "position":
      validateGroupedExpr(e.needle, groupDefs, columns, inAgg);
      validateGroupedExpr(e.haystack, groupDefs, columns, inAgg);
      return;
    case "substring_sql":
      validateGroupedExpr(e.source, groupDefs, columns, inAgg);
      if (e.from) validateGroupedExpr(e.from, groupDefs, columns, inAgg);
      if (e.forLen) validateGroupedExpr(e.forLen, groupDefs, columns, inAgg);
      if (e.similar) validateGroupedExpr(e.similar, groupDefs, columns, inAgg);
      if (e.escape) validateGroupedExpr(e.escape, groupDefs, columns, inAgg);
      return;
    case "overlay":
      validateGroupedExpr(e.source, groupDefs, columns, inAgg);
      validateGroupedExpr(e.placing, groupDefs, columns, inAgg);
      validateGroupedExpr(e.from, groupDefs, columns, inAgg);
      if (e.forLen) validateGroupedExpr(e.forLen, groupDefs, columns, inAgg);
      return;
    case "trim":
      validateGroupedExpr(e.source, groupDefs, columns, inAgg);
      if (e.chars) validateGroupedExpr(e.chars, groupDefs, columns, inAgg);
      return;
    case "extract":
      validateGroupedExpr(e.source, groupDefs, columns, inAgg);
      return;
    default:
      return;
  }
}

function validateGroupedTargets(
  targets: SelectTarget[],
  groupDefs: GroupExprDef[],
  columns: Relation["columns"],
): void {
  for (const t of targets) {
    if (t.expr.type === "star") {
      if (t.expr.table) {
        const label = t.expr.table[t.expr.table.length - 1]!;
        for (const c of columns) {
          if (c.table === label && !c.hidden) {
            const parts: string[] = c.table ? [c.table, c.name] : [c.name];
            validateGroupedExpr({ type: "colref", parts }, groupDefs, columns, false);
          }
        }
      } else {
        for (const c of columns) {
          if (!c.hidden) {
            const parts: string[] = c.table ? [c.table, c.name] : [c.name];
            validateGroupedExpr({ type: "colref", parts }, groupDefs, columns, false);
          }
        }
      }
      continue;
    }
    validateGroupedExpr(t.expr, groupDefs, columns, false);
  }
}

function validateGroupedQuery(
  core: SelectCore,
  groupDefs: GroupExprDef[],
  columns: Relation["columns"],
  orderBy: OrderByItem[] = [],
): void {
  validateGroupedTargets(core.targets, groupDefs, columns);
  if (core.having) validateGroupedExpr(core.having, groupDefs, columns, false);
  for (const ob of orderBy) validateGroupedExpr(ob.expr, groupDefs, columns, false);
}

/** one output row context: either a plain source row or an aggregated group */
interface RowCtx {
  scope: RowScope;
  grouped: boolean;
  aggMap: Map<FuncCall, TypedValue> | null;
  /** values of all group exprs; null datum when expr not in the active set */
  groupValues: TypedValue[] | null;
  activeSet: boolean[] | null;
}

function computeAggregate(env: ExecEnv, call: FuncCall, rows: RowScope[], probeScope: RowScope | null): TypedValue {
  const ctx = env.ctx;
  const name = call.name[call.name.length - 1]!;
  const orderedSet = isOrderedSetAggregate(name);

  interface Tuple {
    args: TypedValue[];
    sortKey: TypedValue[] | null;
  }
  const orderBy = orderedSet ? (call.withinGroupOrderBy ?? []) : (call.orderBy ?? []);
  const tuples: Tuple[] = [];

  for (const rscope of rows) {
    const scope = makeEvalScope(env, rscope);
    if (call.filter) {
      const f = evalExpr(ctx, scope, call.filter);
      if (f.v !== true) continue;
    }
    let args: TypedValue[];
    if (call.star) {
      args = [];
    } else if (orderedSet) {
      const direct = call.args.map((a) => evalExpr(ctx, scope, a));
      const value = evalExpr(ctx, scope, orderBy[0]!.expr);
      args = [...direct, value];
    } else {
      args = call.args.map((a) => evalExpr(ctx, scope, a));
    }
    const sortKey = orderBy.length > 0 && !orderedSet ? orderBy.map((ob) => evalExpr(ctx, scope, ob.expr)) : null;
    tuples.push({ args, sortKey });
  }

  // ORDER BY inside aggregate
  if (orderBy.length > 0 && !orderedSet) {
    tuples.sort((a, b) => {
      for (let i = 0; i < orderBy.length; i++) {
        const ob = orderBy[i]!;
        const av = a.sortKey![i]!;
        const bv = b.sortKey![i]!;
        const dir = ob.dir ?? "asc";
        const nullsFirst = ob.nulls ? ob.nulls === "first" : dir === "desc";
        if (av.v === null || bv.v === null) {
          if (av.v === null && bv.v === null) continue;
          const nullCmp = av.v === null ? -1 : 1;
          const c = nullsFirst ? nullCmp : -nullCmp;
          if (c !== 0) return c;
          continue;
        }
        const t = unifyAggType(av.t, bv.t);
        let c =
          typeof av.v === "string" && typeof bv.v === "string" && ["text", "varchar", "bpchar", "unknown"].includes(t)
            ? compareText(ctx.state, av.v, bv.v, av.collation ?? bv.collation)
            : datumCompare(t === UNKNOWN ? "text" : t, av.v, bv.v, ctx);
        if (dir === "desc") c = -c;
        if (c !== 0) return c;
      }
      return 0;
    });
  }

  // ordered-set aggregates sort by the within-group value
  if (orderedSet && tuples.length > 0) {
    const ob = orderBy[0]!;
    const dir = ob.dir ?? "asc";
    const nullsFirst = ob.nulls ? ob.nulls === "first" : dir === "desc";
    const vi = call.args.length;
    tuples.sort((a, b) => {
      const av = a.args[vi]!;
      const bv = b.args[vi]!;
      if (av.v === null || bv.v === null) {
        if (av.v === null && bv.v === null) return 0;
        const nullCmp = av.v === null ? -1 : 1;
        return nullsFirst ? nullCmp : -nullCmp;
      }
      const t = unifyAggType(av.t, bv.t);
      let c =
        typeof av.v === "string" && typeof bv.v === "string" && ["text", "varchar", "bpchar", "unknown"].includes(t)
          ? compareText(ctx.state, av.v, bv.v, av.collation ?? bv.collation)
          : datumCompare(t === UNKNOWN ? "text" : t, av.v, bv.v, ctx);
      if (dir === "desc") c = -c;
      return c;
    });
    // nulls in the within-group value are ignored by these aggregates
  }

  // DISTINCT
  let effective = tuples;
  if (call.distinct) {
    const seen = new Set<string>();
    effective = [];
    for (const t of tuples) {
      const key = t.args
        .map((a) => (a.v === null ? "\u0000N" : datumKey(a.t === UNKNOWN ? "text" : a.t, a.v)))
        .join("\u0001");
      if (seen.has(key)) continue;
      seen.add(key);
      effective.push(t);
    }
  }

  const argCount = call.star ? 0 : orderedSet ? call.args.length + 1 : call.args.length;
  const argTypes: TypeId[] = [];
  for (let i = 0; i < argCount; i++) {
    let t: TypeId = UNKNOWN;
    for (const tuple of effective) {
      t = unifyAggType(t, tuple.args[i]!.t);
    }
    argTypes.push(t);
  }
  if (effective.length === 0 && probeScope !== null && argCount > 0) {
    const scope = makeEvalScope(env, probeScope);
    for (let i = 0; i < argCount; i++) {
      if (argTypes[i] !== UNKNOWN) continue;
      if (call.star) continue;
      const expr = orderedSet && i >= call.args.length ? orderBy[0]!.expr : (call.args[i] ?? orderBy[0]!.expr);
      if (!expr) continue;
      const v = evalExpr(ctx, scope, expr);
      argTypes[i] = v.t === UNKNOWN ? "text" : v.t;
    }
  }

  const acc = createAggregate(ctx, name, argTypes);
  for (const t of effective) acc.step(t.args);
  return acc.result();
}

// ---------------------------------------------------------------------------
// sorting
// ---------------------------------------------------------------------------

export interface SortSpec {
  colIdx: number;
  dir: "asc" | "desc";
  nullsFirst: boolean;
}

export function sortRows(env: ExecEnv, rel: Relation, specs: SortSpec[]): void {
  const ctx = env.ctx;
  const indexed = rel.rows.map((row, i) => ({ row, i }));
  indexed.sort((a, b) => {
    checkStatementTimeout(ctx.state);
    for (const s of specs) {
      const av = a.row[s.colIdx] ?? null;
      const bv = b.row[s.colIdx] ?? null;
      if (av === null || bv === null) {
        if (av === null && bv === null) continue;
        const nullCmp = av === null ? -1 : 1;
        const c = s.nullsFirst ? nullCmp : -nullCmp;
        if (c !== 0) return c;
        continue;
      }
      const t = rel.columns[s.colIdx]!.type;
      let c =
        typeof av === "string" && typeof bv === "string" && ["text", "varchar", "bpchar", "unknown"].includes(t)
          ? compareText(ctx.state, av, bv, rel.columns[s.colIdx]!.collation)
          : datumCompare(t === UNKNOWN ? "text" : t, av, bv, ctx);
      if (s.dir === "desc") c = -c;
      if (c !== 0) return c;
    }
    return a.i - b.i; // stable
  });
  rel.rows = indexed.map((x) => x.row);
}

function orderDirection(ob: OrderByItem): { dir: "asc" | "desc"; nullsFirst: boolean } {
  let dir: "asc" | "desc" = ob.dir ?? "asc";
  if (ob.using === ">") dir = "desc";
  else if (ob.using === "<") dir = "asc";
  const nullsFirst = ob.nulls ? ob.nulls === "first" : dir === "desc";
  return { dir, nullsFirst };
}

/** ORDER BY over a set-op/VALUES output: names, positions, or exprs over output columns */
function outputOrderSpecs(env: ExecEnv, rel: Relation, orderBy: OrderByItem[]): SortSpec[] {
  if (orderBy.length === 0) return [];
  const specs: SortSpec[] = [];
  const extraCols: Array<{ name: string; type: TypeId; table: null; hidden: true }> = [];
  const extraExprs: Expr[] = [];
  for (const ob of orderBy) {
    const { dir, nullsFirst } = orderDirection(ob);
    const pos = orderPosition(ob.expr, rel);
    if (pos !== null) {
      specs.push({ colIdx: pos, dir, nullsFirst });
      continue;
    }
    specs.push({ colIdx: rel.columns.length + extraCols.length, dir, nullsFirst });
    extraCols.push({ name: `__ord${extraCols.length}`, type: UNKNOWN, table: null, hidden: true });
    extraExprs.push(ob.expr);
  }
  if (extraExprs.length > 0) {
    const baseCols = rel.columns.slice();
    rel.columns = [...rel.columns, ...extraCols];
    rel.rows = rel.rows.map((row) => {
      const scope = new RowScope(baseCols, row, env.outer);
      const extras = extraExprs.map((e) => evalScalar(env, scope, e));
      for (let k = 0; k < extras.length; k++) {
        const col = rel.columns[baseCols.length + k]!;
        col.type = unifyAggType(col.type, extras[k]!.t);
        col.collation = extras[k]!.collation;
      }
      return [...row, ...extras.map((x) => x.v)];
    });
  }
  return specs;
}

function orderPosition(e: Expr, rel: Relation): number | null {
  const visible = rel.columns.map((c, i) => ({ c, i })).filter(({ c }) => !c.hidden);
  if (e.type === "number_lit" && /^\d+$/.test(e.raw)) {
    const k = Number(e.raw);
    const v = visible[k - 1];
    if (!v) {
      throw pgError("invalid_column_reference", `ORDER BY position ${k} is not in select list`, "42P10");
    }
    return v.i;
  }
  if (e.type === "colref" && e.parts.length === 1) {
    const name = e.parts[0]!;
    const matches = visible.filter(({ c }) => c.name === name);
    if (matches.length === 1) return matches[0]!.i;
    if (matches.length > 1) {
      throw pgError("ambiguous_column", `ORDER BY "${name}" is ambiguous`, "42702");
    }
  }
  return null;
}

function stripHidden(rel: Relation): Relation {
  if (!rel.columns.some((c) => c.hidden)) return rel;
  const keep = rel.columns.map((c, i) => ({ c, i })).filter(({ c }) => !c.hidden);
  return {
    columns: keep.map(({ c }) => c),
    rows: rel.rows.map((row) => keep.map(({ i }) => row[i] ?? null)),
  };
}

function applyLimitOffset(
  env: ExecEnv,
  rel: Relation,
  limit: Expr | null,
  offset: Expr | null,
  tieSpecs?: SortSpec[],
): Relation {
  let rows = rel.rows;
  if (offset) {
    const v = evalScalar(env, env.outer, offset);
    if (v.v !== null) {
      const n = Number(castTo(env.ctx, v, "int8", {}).v as bigint);
      if (n < 0) throw pgError("invalid_row_count", "OFFSET must not be negative", "2201X");
      rows = rows.slice(n);
    }
  }
  if (limit) {
    const v = evalScalar(env, env.outer, limit);
    if (v.v !== null) {
      const n = Number(castTo(env.ctx, v, "int8", {}).v as bigint);
      if (n < 0) throw pgError("invalid_row_count", "LIMIT must not be negative", "2201W");
      let end = Math.min(n, rows.length);
      if (tieSpecs && end > 0 && end < rows.length) {
        // FETCH ... WITH TIES: extend past the limit while sort keys stay equal
        const boundary = rows[end - 1]!;
        while (end < rows.length && sortKeysEqual(env, rel, tieSpecs, boundary, rows[end]!)) end++;
      }
      rows = rows.slice(0, end);
    }
  }
  return { columns: rel.columns, rows };
}

function sortKeysEqual(env: ExecEnv, rel: Relation, specs: SortSpec[], a: Datum[], b: Datum[]): boolean {
  for (const s of specs) {
    const av = a[s.colIdx] ?? null;
    const bv = b[s.colIdx] ?? null;
    if (av === null || bv === null) {
      if (av !== bv) return false;
      continue;
    }
    const t = rel.columns[s.colIdx]!.type;
    if (datumCompare(t === UNKNOWN ? "text" : t, av, bv, env.ctx) !== 0) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// set operations / VALUES
// ---------------------------------------------------------------------------

function executeValues(env: ExecEnv, body: ValuesBody): Relation {
  const width = body.rows[0]?.length ?? 0;
  const columns: Relation["columns"] = [];
  for (let i = 0; i < width; i++) {
    columns.push({ name: `column${i + 1}`, type: UNKNOWN, table: null });
  }
  const rows: Datum[][] = [];
  const types: TypeId[] = new Array(width).fill(UNKNOWN);
  const rawRows: TypedValue[][] = [];
  for (const exprRow of body.rows) {
    if (exprRow.length !== width) {
      throw pgError("syntax", "VALUES lists must all be the same length", "42601");
    }
    const vals = exprRow.map((e) => evalScalar(env, env.outer, e));
    for (let i = 0; i < width; i++) {
      const t = unifyTypes(types[i]!, vals[i]!.t);
      if (t !== null) types[i] = t;
    }
    rawRows.push(vals);
  }
  for (const vals of rawRows) {
    rows.push(
      vals.map((v, i) => {
        const t = types[i]!;
        if (v.v === null || t === UNKNOWN) return v.v;
        return castTo(env.ctx, v, t, {}).v;
      }),
    );
  }
  for (let i = 0; i < width; i++) {
    columns[i]!.type = types[i] === UNKNOWN ? "text" : types[i]!;
  }
  return { columns, rows };
}

function setOpRelation(env: ExecEnv, op: SetOp): Relation {
  const ctx = env.ctx;
  const left = executeBody(env, op.left);
  const right = executeBody(env, op.right);
  if (left.columns.length !== right.columns.length) {
    throw pgError("syntax", `each ${op.op.toUpperCase()} query must have the same number of columns`, "42601");
  }
  const types: TypeId[] = left.columns.map((lc, i) => {
    const rc = right.columns[i]!;
    const t = unifyTypes(lc.type, rc.type);
    if (t === null) {
      throw pgError(
        "datatype_mismatch",
        `${op.op.toUpperCase()} types ${lc.type} and ${rc.type} cannot be matched`,
        "42804",
      );
    }
    return t === UNKNOWN ? "text" : t;
  });
  const columns = left.columns.map((c, i) => ({ name: c.name, type: types[i]!, table: null as string | null }));

  const normalize = (rel: Relation): Datum[][] =>
    rel.rows.map((row) =>
      row.map((v, i) => {
        if (v === null) return null;
        const srcT = rel.columns[i]!.type;
        if (srcT === types[i]) return v;
        return castTo(ctx, tv(srcT === UNKNOWN ? "text" : srcT, v), types[i]!, {}).v;
      }),
    );
  const lrows = normalize(left);
  const rrows = normalize(right);
  const keyOf = (row: Datum[]) => row.map((v, i) => (v === null ? "\u0000N" : datumKey(types[i]!, v))).join("\u0001");

  let rows: Datum[][];
  switch (op.op) {
    case "union": {
      rows = [...lrows, ...rrows];
      if (!op.all) {
        const seen = new Set<string>();
        rows = rows.filter((r) => {
          const k = keyOf(r);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      break;
    }
    case "intersect": {
      const rightCounts = new Map<string, number>();
      for (const r of rrows) {
        const k = keyOf(r);
        rightCounts.set(k, (rightCounts.get(k) ?? 0) + 1);
      }
      rows = [];
      const emitted = new Set<string>();
      for (const r of lrows) {
        const k = keyOf(r);
        const avail = rightCounts.get(k) ?? 0;
        if (avail <= 0) continue;
        if (op.all) {
          rightCounts.set(k, avail - 1);
          rows.push(r);
        } else if (!emitted.has(k)) {
          emitted.add(k);
          rows.push(r);
        }
      }
      break;
    }
    case "except": {
      const rightCounts = new Map<string, number>();
      for (const r of rrows) {
        const k = keyOf(r);
        rightCounts.set(k, (rightCounts.get(k) ?? 0) + 1);
      }
      rows = [];
      const emitted = new Set<string>();
      for (const r of lrows) {
        const k = keyOf(r);
        if (op.all) {
          const avail = rightCounts.get(k) ?? 0;
          if (avail > 0) {
            rightCounts.set(k, avail - 1);
            continue;
          }
          rows.push(r);
        } else {
          if (rightCounts.has(k) || emitted.has(k)) continue;
          emitted.add(k);
          rows.push(r);
        }
      }
      break;
    }
  }
  return { columns, rows };
}

export function executeBody(env: ExecEnv, body: SelectBody): Relation {
  const started = env.executionTrace ? performance.now() : 0;
  const result = executeBodyImpl(env, body);
  traceRows(env, body, "body", result.rows.length, performance.now() - started);
  return result;
}
function executeBodyImpl(env: ExecEnv, body: SelectBody): Relation {
  switch (body.type) {
    case "select_core":
      return stripHidden(executeCore(env, body, []));
    case "setop":
      return setOpRelation(env, body);
    case "values":
      return executeValues(env, body);
  }
}

// ---------------------------------------------------------------------------
// SELECT core
// ---------------------------------------------------------------------------

interface ProjItem {
  name: string;
  kind: "col" | "expr" | "srf";
  colIdx: number;
  expr: Expr | null;
  hidden: boolean;
  /** kind "srf" whose set-returning call sits inside `expr` (`generate_series(...)::date`) */
  srfCall?: FuncCall;
}

function isBuiltinSrfCall(e: Expr): boolean {
  return e.type === "func" && !e.over && e.name.length === 1 && isSrfName(e.name[0]!) && !isAggregateName(e.name[0]!);
}

/** The first built-in set-returning call nested in a select-list expression (not in a subquery or aggregate). */
function findNestedSrfCall(e: unknown): FuncCall | null {
  if (!e || typeof e !== "object") return null;
  if (Array.isArray(e)) {
    for (const item of e) {
      const found = findNestedSrfCall(item);
      if (found) return found;
    }
    return null;
  }
  // a subquery (scalar, EXISTS, IN, ANY, ARRAY(...)) is its own query level
  if ((e as { type?: unknown }).type === "select") return null;
  const node = e as Expr;
  if (node.type === "subquery_expr" || node.type === "array_query") return null;
  if (node.type === "func") {
    if (isBuiltinSrfCall(node)) return node;
    if (node.over || isAggregateName(node.name[node.name.length - 1]!)) return null;
  }
  for (const value of Object.values(node as unknown as Record<string, unknown>)) {
    if (value && typeof value === "object") {
      const found = findNestedSrfCall(value);
      if (found) return found;
    }
  }
  return null;
}

/** The attribute names of the composite type `base` evaluates to, when that type is known without evaluating it. */
function compositeStarFields(env: ExecEnv, columns: Relation["columns"], base: Expr): string[] | null {
  let type: TypeId | null = null;
  if (base.type === "colref") {
    const name = base.parts[base.parts.length - 1]!;
    const table = base.parts.length > 1 ? base.parts[base.parts.length - 2]! : null;
    type = columns.find((c) => c.name === name && (table === null || c.table === table))?.type ?? null;
  } else if (base.type === "cast") {
    type = resolveTypeName(env.ctx.state, base.target).column.id;
  }
  return type ? (env.ctx.compositeAttributes(type)?.names ?? null) : null;
}

function expandTargets(
  core: SelectCore,
  columns: Relation["columns"],
  compositeFields?: (base: Expr) => string[] | null,
): ProjItem[] {
  const items: ProjItem[] = [];
  for (const t of core.targets) {
    // `(composite).*`: one column per attribute
    const fields = t.expr.type === "field_select" && t.expr.field === "*" ? compositeFields?.(t.expr.base) : null;
    if (fields && t.expr.type === "field_select") {
      for (const field of fields) {
        const expr: Expr = { type: "field_select", base: t.expr.base, field };
        items.push({ name: field, kind: "expr", colIdx: -1, expr, hidden: false });
      }
      continue;
    }
    if (t.expr.type === "star") {
      if (t.expr.table) {
        const label = t.expr.table[t.expr.table.length - 1]!;
        let any = false;
        for (let i = 0; i < columns.length; i++) {
          const c = columns[i]!;
          if (c.table === label && !c.system) {
            any = true;
            items.push({ name: c.name, kind: "col", colIdx: i, expr: null, hidden: false });
          }
        }
        if (!any) {
          throw pgError("undefined_table", `missing FROM-clause entry for table "${label}"`, "42P01");
        }
      } else {
        for (let i = 0; i < columns.length; i++) {
          const c = columns[i]!;
          if (!c.hidden) {
            items.push({ name: c.name, kind: "col", colIdx: i, expr: null, hidden: false });
          }
        }
      }
      continue;
    }
    const name = t.alias ?? inferColumnName(t.expr);
    if (isBuiltinSrfCall(t.expr)) {
      items.push({ name, kind: "srf", colIdx: -1, expr: t.expr, hidden: false });
      continue;
    }
    const nested = findNestedSrfCall(t.expr);
    items.push(
      nested
        ? { name, kind: "srf", colIdx: -1, expr: t.expr, hidden: false, srfCall: nested }
        : { name, kind: "expr", colIdx: -1, expr: t.expr, hidden: false },
    );
  }
  return items;
}

/**
 * The type modifier a projected column carries to the client (RowDescription's `atttypmod`): that
 * of a table column read as is, or of the type a cast names. Anything computed has none.
 */
function projectedMod(
  ctx: ExecEnv["ctx"],
  srcCols: Relation["columns"],
  item: { kind: string; colIdx: number; expr: Expr | null },
): TypeMod | null {
  if (item.kind === "col") return srcCols[item.colIdx]?.mod ?? null;
  let expr = item.expr;
  while (expr?.type === "collate") expr = expr.expr;
  if (expr?.type === "cast") return resolveTypeName(ctx.state, expr.target).column.mod;
  if (expr?.type !== "colref") return null;
  const at = resolveColIdx(srcCols, expr.parts);
  return at === null ? null : (srcCols[at]?.mod ?? null);
}

/** Plan-time boolean typing for WHERE/HAVING (PostgreSQL rejects non-bool before scanning). */
function checkPredicateType(
  env: ExecEnv,
  columns: Relation["columns"],
  rangeVars: Set<string>,
  e: Expr,
  kind: string,
  extras?: ScopeExtras,
): void {
  const probe = new RowScope(
    columns,
    columns.map(() => null),
    env.outer,
    rangeVars,
  );
  checkBoolExprType(env.ctx, makeEvalScope(env, probe, { ...extras, typeProbe: true }), e, kind);
}

export function executeCore(
  env0: ExecEnv,
  core: SelectCore,
  orderBy: OrderByItem[],
  opts?: { hasLimit?: boolean },
): Relation {
  const env = env0;
  const ctx = env.ctx;

  // 1. FROM
  // The old path built/stamped every tuple before replacing it with an index result.
  // Resolve safe point probes first, then build only column metadata and matching tuples.
  const item = core.from.length === 1 ? core.from[0] : null;
  const pointCandidate =
    item?.type === "from_table" && !item.colAliases?.length && !(item.name.length === 1 && env.ctes.has(item.name[0]!))
      ? env.ctx.state.findTable(item.name)
      : null;
  const pointTable =
    pointCandidate && item?.type === "from_table" && plainTableScan(env, pointCandidate, item) ? pointCandidate : null;
  const scanStarted = env.executionTrace ? performance.now() : 0;
  const path =
    !env.shapeOnly && pointTable && item?.type === "from_table"
      ? chooseReadPath(env, pointTable, item.alias ?? item.name.at(-1)!, core.where, orderBy)
      : null;
  const access = path?.index && pointTable ? readIndexRows(env, pointTable, path) : null;
  const source =
    access !== null && item ? materializeItem(env, item, env.outer, true) : buildFrom(env, core.from, core.where);
  const srcCols = source.rel.columns;
  const rangeVars = source.rangeVars;

  const rowScope = (row: Datum[]) => {
    checkStatementTimeout(env.ctx.state);
    return new RowScope(srcCols, row, env.outer, rangeVars);
  };

  // 2. WHERE
  let srcRows =
    access !== null && pointTable
      ? access.map((index) => withSystemValues(pointTable, pointTable.rowAt(index), index))
      : source.rel.rows;
  if (access !== null && item) traceRows(env, item, "scan", srcRows.length, performance.now() - scanStarted);
  if (core.where) {
    checkPredicateType(env, srcCols, rangeVars, core.where, "WHERE");
    const where = core.where;
    const candidates = access === null ? catalogKeyCandidates(env, where, srcCols, rangeVars, srcRows) : null;
    srcRows = (candidates ?? srcRows).filter((row) => evalPredicate(env, rowScope(row), where));
  }

  traceRows(env, core, "filtered", srcRows.length, performance.now() - scanStarted);
  // 3. collect aggregate / window / grouping calls
  const collector: AggCollector = { aggs: [], windows: [], groupings: [] };
  for (const t of core.targets) collectCalls(t.expr.type === "star" ? null : t.expr, collector);
  collectCalls(core.having, collector);
  for (const ob of orderBy) collectCalls(ob.expr, collector);
  if (core.distinct?.on) {
    for (const e of core.distinct.on) collectCalls(e, collector);
  }

  const grouped = core.groupBy !== null || collector.aggs.length > 0 || core.having !== null;

  // 4. build row contexts
  let ctxs: RowCtx[];
  let groupDefs: GroupExprDef[] = [];

  if (!grouped) {
    ctxs = srcRows.map((row) => ({
      scope: rowScope(row),
      grouped: false,
      aggMap: null,
      groupValues: null,
      activeSet: null,
    }));
  } else {
    const canResolve = (parts: string[]) => resolveColIdx(srcCols, parts) !== null;
    let sets: Expr[][] = core.groupBy === null ? [[]] : expandGroupItems(core.groupBy, core.targets, canResolve);
    if (core.groupDistinct) {
      const sigs = new Set<string>();
      sets = sets.filter((s) => {
        const sig = JSON.stringify(s);
        if (sigs.has(sig)) return false;
        sigs.add(sig);
        return true;
      });
    }
    // all distinct group exprs across sets
    for (const set of sets) {
      for (const e of set) {
        if (!groupDefs.some((d) => exprEq(d.expr, e))) {
          groupDefs.push({ expr: e, colIdx: e.type === "colref" ? resolveColIdx(srcCols, e.parts) : null });
        }
      }
    }
    groupDefs = groupDefs.map((d) => ({
      expr: d.expr,
      colIdx: d.expr.type === "colref" ? resolveColIdx(srcCols, d.expr.parts) : null,
    }));
    for (const idx of primaryKeyDependentColumns(env, core.from, srcCols, sets)) {
      if (groupDefs.some((d) => d.colIdx === idx)) continue;
      const c = srcCols[idx]!;
      groupDefs.push({ expr: { type: "colref", parts: [c.table!, c.name] }, colIdx: idx, dependent: true });
    }

    ctxs = [];
    for (const set of sets) {
      const activeSet = groupDefs.map((d) => d.dependent === true || set.some((e) => exprEq(d.expr, e)));
      // group rows by key over this set
      const groups = new Map<string, Datum[][]>();
      if (set.length === 0) {
        groups.set("", srcRows);
      } else {
        for (const row of srcRows) {
          const scope = rowScope(row);
          const key = set
            .map((e) => {
              const v = evalScalar(env, scope, e);
              return v.v === null ? "\u0000N" : datumKey(v.t === UNKNOWN ? "text" : v.t, v.v);
            })
            .join("\u0001");
          const list = groups.get(key);
          if (list) list.push(row);
          else groups.set(key, [row]);
        }
      }
      for (const rows of groups.values()) {
        const repRow = rows[0] ?? srcCols.map(() => null);
        const repScope = rowScope(repRow);
        const groupValues: TypedValue[] = groupDefs.map((d, di) => {
          if (!activeSet[di]) {
            // probe the type from the representative row when possible
            if (rows.length > 0) {
              const probe = evalScalar(env, repScope, d.expr);
              return tv(probe.t, null);
            }
            return tv(UNKNOWN, null);
          }
          if (rows.length === 0) return tv(UNKNOWN, null);
          return evalScalar(env, repScope, d.expr);
        });
        const aggMap = new Map<FuncCall, TypedValue>();
        const groupScopes = rows.map((r) => rowScope(r));
        for (const agg of collector.aggs) {
          aggMap.set(agg, computeAggregate(env, agg, groupScopes, repScope));
        }
        ctxs.push({
          scope: repScope,
          grouped: true,
          aggMap,
          groupValues,
          activeSet,
        });
      }
    }
  }

  const extrasFor = (rc: RowCtx, windowAt?: (call: FuncCall) => TypedValue | undefined): ScopeExtras => ({
    aggMap: rc.aggMap,
    windowAt,
    strictGrouping: rc.grouped,
    exprOverride: rc.grouped
      ? (e) => {
          for (let di = 0; di < groupDefs.length; di++) {
            if (groupDefMatches(groupDefs[di]!, e, srcCols)) {
              return rc.groupValues![di]!;
            }
          }
          return undefined;
        }
      : undefined,
    groupingValue: rc.grouped
      ? (e) => {
          const g = e as Extract<Expr, { type: "grouping_func" }>;
          let mask = 0;
          for (const arg of g.args) {
            const di = groupDefs.findIndex((d) => !d.dependent && groupDefMatches(d, arg, srcCols));
            if (di === -1) {
              throw pgError(
                "grouping_error",
                "arguments to GROUPING must be grouping expressions of the associated query level",
                "42803",
              );
            }
            mask = (mask << 1) | (rc.activeSet![di] ? 0 : 1);
          }
          return tv("int4", mask);
        }
      : undefined,
  });

  if (core.having) {
    // Empty grouped input: aggregate HAVING is vacuous (PG returns 0 rows); literals still type-check.
    if (ctxs.length > 0) {
      checkPredicateType(env, srcCols, rangeVars, core.having, "HAVING", extrasFor(ctxs[0]!));
    } else if (!exprHasAggregateCall(core.having)) {
      checkPredicateType(env, srcCols, rangeVars, core.having, "HAVING");
    }
  }

  if (grouped) {
    validateGroupedQuery(core, groupDefs, srcCols, orderBy);
  }

  // 5. HAVING
  if (core.having) {
    const having = core.having;
    ctxs = ctxs.filter((rc) => evalPredicate(env, rc.scope, having, extrasFor(rc), "HAVING"));
  }

  // 6. window functions
  const windowMaps = new Map<FuncCall, TypedValue[]>();
  if (collector.windows.length > 0) {
    const evalAt = (i: number, e: Expr): TypedValue => {
      const rc = ctxs[i]!;
      return evalScalar(env, rc.scope, e, extrasFor(rc));
    };
    const maps = computeWindowValues(ctx, collector.windows, ctxs.length, evalAt, core.windows);
    for (const [call, values] of maps) windowMaps.set(call, values);
  }

  // 7. projection plan
  const projItems = expandTargets(core, srcCols, (base) => compositeStarFields(env, srcCols, base));
  const visibleCount = projItems.length;

  // ORDER BY resolution
  const sortSpecs: SortSpec[] = [];
  const orderExprs: Array<{ item: ProjItem; spec: SortSpec }> = [];
  for (const ob of orderBy) {
    const { dir, nullsFirst } = orderDirection(ob);
    // position
    if (ob.expr.type === "number_lit" && /^\d+$/.test(ob.expr.raw)) {
      const k = Number(ob.expr.raw);
      if (k < 1 || k > visibleCount) {
        throw pgError("invalid_column_reference", `ORDER BY position ${k} is not in select list`, "42P10");
      }
      sortSpecs.push({ colIdx: k - 1, dir, nullsFirst });
      continue;
    }
    // output name
    if (ob.expr.type === "colref" && ob.expr.parts.length === 1) {
      const name = ob.expr.parts[0]!;
      const matches = projItems.map((p, i) => ({ p, i })).filter(({ p }) => !p.hidden && p.name === name);
      if (matches.length === 1) {
        sortSpecs.push({ colIdx: matches[0]!.i, dir, nullsFirst });
        continue;
      }
      if (matches.length > 1) {
        // PG resolves ambiguous ORDER BY names against the FROM list instead
        const idx = resolveColIdx(srcCols, ob.expr.parts);
        if (idx === null) {
          throw pgError("ambiguous_column", `ORDER BY "${name}" is ambiguous`, "42702");
        }
      }
    }
    const item: ProjItem = { name: `__ord${orderExprs.length}`, kind: "expr", colIdx: -1, expr: ob.expr, hidden: true };
    const spec: SortSpec = { colIdx: projItems.length, dir, nullsFirst };
    projItems.push(item);
    sortSpecs.push(spec);
    orderExprs.push({ item, spec });
  }

  // Plain DISTINCT (no LIMIT): PG sorts by ORDER BY keys plus remaining select-list columns, then Unique.
  if (core.distinct && !core.distinct.on && sortSpecs.length > 0 && !opts?.hasLimit) {
    const used = new Set(sortSpecs.map((s) => s.colIdx));
    for (let i = 0; i < visibleCount; i++) {
      if (projItems[i]!.hidden || used.has(i)) continue;
      sortSpecs.push({ colIdx: i, dir: "asc", nullsFirst: false });
      used.add(i);
    }
  }

  // DISTINCT ON hidden columns
  const distinctOnIdx: number[] = [];
  if (core.distinct?.on) {
    for (const e of core.distinct.on) {
      // reuse an output column when the expression matches positionally/by name
      let matched: number | null = null;
      if (e.type === "number_lit" && /^\d+$/.test(e.raw)) {
        const k = Number(e.raw);
        if (k >= 1 && k <= visibleCount) matched = k - 1;
      } else if (e.type === "colref" && e.parts.length === 1) {
        const ms = projItems
          .slice(0, visibleCount)
          .map((p, i) => ({ p, i }))
          .filter(({ p }) => p.name === e.parts[0]);
        if (ms.length === 1) {
          const cand = ms[0]!;
          if (cand.p.kind === "col" && resolveColIdx(srcCols, e.parts) === cand.p.colIdx) matched = cand.i;
          else if (cand.p.expr && exprEq(cand.p.expr, e)) matched = cand.i;
        }
      } else {
        const ms = projItems
          .slice(0, visibleCount)
          .map((p, i) => ({ p, i }))
          .filter(({ p }) => p.expr && exprEq(p.expr, e));
        if (ms.length > 0) matched = ms[0]!.i;
      }
      if (matched !== null) {
        distinctOnIdx.push(matched);
      } else {
        distinctOnIdx.push(projItems.length);
        projItems.push({ name: `__don${distinctOnIdx.length}`, kind: "expr", colIdx: -1, expr: e, hidden: true });
      }
    }
  }

  // 8. evaluate projection
  const outColumns: Relation["columns"] = projItems.map((p) => ({
    name: p.name,
    type: p.kind === "col" ? srcCols[p.colIdx]!.type : UNKNOWN,
    mod: projectedMod(ctx, srcCols, p),
    collation: p.kind === "col" ? srcCols[p.colIdx]!.collation : undefined,
    table: null,
    hidden: p.hidden,
  }));

  const outRows: Datum[][] = [];
  // per emitted row, the cell types it was produced with (groups may disagree,
  // e.g. sum() over an empty filtered group defaults to numeric while a
  // non-empty group yields int8) — reconciled against the unified column types below
  const outRowTypes: TypeId[][] = [];
  for (let i = 0; i < ctxs.length; i++) {
    const rc = ctxs[i]!;
    const extras = extrasFor(rc, (call) => windowMaps.get(call)?.[i]);
    const cells: Array<{ values: Datum[]; type: TypeId; collation?: string }> = [];
    let expansion = 1;
    for (const p of projItems) {
      if (p.kind === "col") {
        if (rc.grouped) {
          // a bare source column in a grouped query must be a grouping column
          const c = srcCols[p.colIdx]!;
          const pseudo: Expr = { type: "colref", parts: c.table ? [c.table, c.name] : [c.name] };
          const v = evalScalar(env, rc.scope, pseudo, extras);
          cells.push({ values: [v.v], type: v.t, collation: v.collation });
        } else {
          cells.push({
            values: [rc.scope.row[p.colIdx] ?? null],
            type: srcCols[p.colIdx]!.type,
            collation: srcCols[p.colIdx]!.collation,
          });
        }
        continue;
      }
      if (p.kind === "srf") {
        const call = p.srfCall ?? (p.expr as FuncCall);
        const scope = makeEvalScope(env, rc.scope, extras);
        const args = call.args.map((a) => evalExpr(ctx, scope, a));
        const srf = getSrfFunctions().get(call.name[0]!)!;
        const res = srf(ctx, args, p.name);
        if (p.srfCall) {
          // evaluate the surrounding expression once per produced row, the call standing for that row's value
          const srfType = res.columns.length === 1 ? res.columns[0]!.type : "record";
          const outer = (value: Datum): TypedValue =>
            evalScalar(env, rc.scope, p.expr!, {
              ...extras,
              exprOverride: (node) => (node === p.srfCall ? tv(srfType, value) : extras.exprOverride?.(node)),
            });
          const srfValue = (r: Datum[]): Datum =>
            res.columns.length === 1
              ? (r[0] ?? null)
              : {
                  kind: "pgrecord" as const,
                  types: res.columns.map((c) => c.type),
                  values: r.slice(),
                  names: res.columns.map((c) => c.name),
                };
          const produced = res.rows.map((r) => outer(srfValue(r)));
          const type = produced[0]?.t ?? outer(null).t;
          cells.push({ values: produced.map((v) => v.v), type });
        } else if (res.columns.length === 1) {
          cells.push({ values: res.rows.map((r) => r[0] ?? null), type: res.columns[0]!.type });
        } else {
          cells.push({
            values: res.rows.map((r) => ({
              kind: "pgrecord" as const,
              types: res.columns.map((c) => c.type),
              values: r.slice(),
              names: res.columns.map((c) => c.name),
            })),
            type: "record",
          });
        }
        expansion = Math.max(expansion, res.rows.length);
        if (res.rows.length === 0) expansion = Math.max(expansion, 0);
        continue;
      }
      const v = evalScalar(env, rc.scope, p.expr!, extras);
      cells.push({ values: [v.v], type: v.t, collation: v.collation });
    }
    const hasSrf = projItems.some((p) => p.kind === "srf");
    if (hasSrf) {
      const srfLens = projItems
        .map((p, k) => ({ p, k }))
        .filter(({ p }) => p.kind === "srf")
        .map(({ k }) => cells[k]!.values.length);
      const maxLen = Math.max(0, ...srfLens);
      expansion = maxLen;
    }
    const cellTypes = cells.map((c) => c.type);
    for (let e = 0; e < expansion; e++) {
      const row: Datum[] = [];
      for (let k = 0; k < projItems.length; k++) {
        const cell = cells[k]!;
        if (projItems[k]!.kind === "srf") {
          row.push(cell.values[e] ?? null);
        } else {
          row.push(cell.values[0] ?? null);
        }
      }
      outRows.push(row);
      outRowTypes.push(cellTypes);
    }
    // unify column types
    for (let k = 0; k < projItems.length; k++) {
      const col = outColumns[k]!;
      col.type = unifyAggType(col.type, cells[k]!.type);
      col.collation = cells[k]!.collation ?? col.collation;
    }
  }

  // resolve UNKNOWN output types via a null probe when there were no rows
  if (ctxs.length === 0) {
    const probeScope = new RowScope(
      srcCols,
      srcCols.map(() => null),
      env.outer,
      rangeVars,
    );
    // aggregates nested inside expressions (`max(x) + 0`, `coalesce(sum(x), 0)`)
    // probe as their empty-input result so the surrounding expression resolves
    const probeAggs = new Map<FuncCall, TypedValue>();
    for (const agg of collector.aggs) {
      probeAggs.set(agg, computeAggregate(env, agg, [], probeScope));
    }
    const probeExtras: ScopeExtras = {
      aggMap: probeAggs,
      windowAt: () => tv(UNKNOWN, null),
      typeProbe: true,
    };
    const probeType = (expr: Expr): TypeId => {
      if (expr.type === "cast") {
        return resolveTypeName(ctx.state, expr.target).column.id;
      }
      if (expr.type === "func") {
        const name = expr.name[expr.name.length - 1]!;
        if (isAggregateName(name)) {
          const argTypes: TypeId[] = expr.args.map((a) => probeType(a));
          return createAggregate(ctx, name, argTypes).result().t;
        }
      }
      return evalScalar(env, probeScope, expr, probeExtras).t;
    };
    // a set-returning call probes through its own result columns (NULL arguments yield no rows)
    const probeSrfType = (p: ProjItem): TypeId => {
      const call = p.srfCall ?? (p.expr as FuncCall);
      const args = call.args.map((a) => evalScalar(env, probeScope, a, probeExtras));
      const res = getSrfFunctions().get(call.name[0]!)!(ctx, args, p.name);
      const srfType = res.columns.length === 1 ? res.columns[0]!.type : "record";
      if (!p.srfCall) return srfType;
      return evalScalar(env, probeScope, p.expr!, {
        ...probeExtras,
        exprOverride: (node) => (node === p.srfCall ? tv(srfType, null) : undefined),
      }).t;
    };
    for (let k = 0; k < projItems.length; k++) {
      const p = projItems[k]!;
      if (outColumns[k]!.type !== UNKNOWN || p.kind === "col") continue;
      const t = p.kind === "srf" ? probeSrfType(p) : probeType(p.expr!);
      outColumns[k]!.type = t === UNKNOWN ? "text" : t;
    }
  }
  for (const c of outColumns) {
    if (c.type === UNKNOWN) c.type = "text";
  }

  // re-cast datums produced under a different per-group type than the final
  // unified column type (sum/min/max defaults over empty groups, mixed branches)
  for (let r = 0; r < outRows.length; r++) {
    const types = outRowTypes[r]!;
    for (let k = 0; k < outColumns.length; k++) {
      const finalT = outColumns[k]!.type;
      const cellT = types[k] ?? finalT;
      const v = outRows[r]![k] ?? null;
      if (v === null || cellT === finalT || cellT === UNKNOWN || finalT === UNKNOWN) continue;
      outRows[r]![k] = castTo(ctx, tv(cellT, v), finalT, { explicit: true }).v;
    }
  }

  let rel: Relation = { columns: outColumns, rows: outRows };

  traceRows(env, core, "projected", rel.rows.length, performance.now() - scanStarted);
  // 9. sort
  if (sortSpecs.length > 0) {
    sortRows(env, rel, sortSpecs);
  }

  // 10. DISTINCT / DISTINCT ON
  if (core.distinct) {
    if (core.distinct.on) {
      const seen = new Set<string>();
      rel.rows = rel.rows.filter((row) => {
        const k = distinctOnIdx
          .map((ci) => {
            const v = row[ci] ?? null;
            return v === null ? "\u0000N" : datumKey(rel.columns[ci]!.type, v);
          })
          .join("\u0001");
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    } else {
      const visible = rel.columns.map((c, i) => ({ c, i })).filter(({ c }) => !c.hidden);
      const seen = new Set<string>();
      rel.rows = rel.rows.filter((row) => {
        const k = visible
          .map(({ c, i }) => {
            const v = row[i] ?? null;
            return v === null ? "\u0000N" : datumKey(c.type, v);
          })
          .join("\u0001");
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }
  }

  if (core.distinct) traceRows(env, core, "distinct", rel.rows.length, performance.now() - scanStarted);
  rel = stripHidden(rel);
  return rel;
}

// ---------------------------------------------------------------------------
// top-level SELECT
// ---------------------------------------------------------------------------

export function executeSelectStmt(env0: ExecEnv, stmt: SelectStmt): Relation {
  const started = env0.executionTrace ? performance.now() : 0;
  const result = executeSelectStmtImpl(env0, stmt);
  traceRows(env0, stmt, "result", result.rows.length, performance.now() - started);
  return result;
}
function executeSelectStmtImpl(env0: ExecEnv, stmt: SelectStmt): Relation {
  const env = applyWith(env0, stmt.with);
  let rel: Relation;
  if (stmt.body.type === "select_core") {
    rel = executeCore(env, stmt.body, stmt.orderBy, { hasLimit: stmt.limit !== null });
  } else {
    rel = executeBody(env, stmt.body);
    const specs = outputOrderSpecs(env, rel, stmt.orderBy);
    if (specs.length > 0) sortRows(env, rel, specs);
    rel = stripHidden(rel);
  }
  if (stmt.limitWithTies) {
    if (stmt.orderBy.length === 0) {
      throw pgError("syntax", "WITH TIES cannot be specified without ORDER BY clause", "42601");
    }
    // rows are already sorted; re-derive the sort key columns over the output
    const tieSpecs = outputOrderSpecs(env, rel, stmt.orderBy);
    return stripHidden(applyLimitOffset(env, rel, stmt.limit, stmt.offset, tieSpecs));
  }
  return applyLimitOffset(env, rel, stmt.limit, stmt.offset);
}

export function selectResult(env: ExecEnv, stmt: SelectStmt): ExecResult {
  return relationResult(executeSelectStmt(env, stmt), "SELECT");
}
