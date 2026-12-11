import type { Expr, FromItem, TableRef } from "../ast/nodes.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import { conjunctions } from "../planner/access.ts";
import { isTruthySql } from "../types/value.ts";
import type { Cell, ExecutionEnv, ScopeRow } from "./env.ts";

/** Apply pure, locally bound WHERE terms before materializing an inner join's Cartesian product. */
export function tryWhereJoin(
  from: FromItem,
  where: Expr,
  env: ExecutionEnv,
  parent: EvalContext | undefined,
  scan: (item: FromItem, env: ExecutionEnv, parent?: EvalContext) => ScopeRow[],
  shape: (item: FromItem, env: ExecutionEnv) => Cell[],
): ScopeRow[] | null {
  if (from.type !== "join") return null;
  const tables: TableRef[] = [];
  const terms = conjunctions(where);
  function flatten(item: FromItem): boolean {
    if (item.type === "join") {
      if (item.using || (item.joinType !== "INNER" && item.joinType !== "CROSS")) return false;
      if (item.on) terms.push(...conjunctions(item.on));
      return flatten(item.left) && flatten(item.right);
    }
    if (item.type !== "table" || env.ctes.has(item.name.toLowerCase())) return false;
    const db = env.state.databaseForSchema(item.schema, item.name);
    if (!db.tables.has(item.name.toLowerCase())) return false;
    tables.push(item);
    return true;
  }
  if (!flatten(from)) return null;
  const shapes = tables.map((item) => shape(item, env));
  function dependencies(expr: Expr, refs: Set<number>): boolean {
    switch (expr.type) {
      case "literal":
      case "null":
      case "parameter":
        return true;
      case "column": {
        const matches = shapes.flatMap((cells, index) =>
          cells
            .filter(
              (cell) =>
                cell.name.toLowerCase() === expr.name.toLowerCase() &&
                (expr.table === null || cell.table?.toLowerCase() === expr.table.toLowerCase()),
            )
            .map(() => index),
        );
        // Missing, ambiguous and correlated names keep the ordinary binding/error path.
        if (matches.length !== 1) return false;
        refs.add(matches[0]!);
        return true;
      }
      case "unary":
      case "collate":
      case "is_bool":
        return dependencies(expr.expr, refs);
      case "binary":
        if (!["=", "==", "!=", "<>", "<", "<=", ">", ">=", "AND", "OR", "IS", "IS NOT"].includes(expr.op)) return false;
        return dependencies(expr.left, refs) && dependencies(expr.right, refs);
      case "between":
        return dependencies(expr.expr, refs) && dependencies(expr.lower, refs) && dependencies(expr.upper, refs);
      case "in":
        return (
          Array.isArray(expr.values) &&
          dependencies(expr.expr, refs) &&
          expr.values.every((value) => dependencies(value, refs))
        );
      default:
        // Functions, subqueries, casts and other potentially effectful expressions stay in place.
        return false;
    }
  }
  const predicates: { expr: Expr; refs: Set<number> }[] = [];
  for (const expr of terms) {
    const refs = new Set<number>();
    if (!dependencies(expr, refs)) return null;
    predicates.push({ expr, refs });
  }
  const matches = (expr: Expr, row: ScopeRow): boolean =>
    isTruthySql(evalExpr(expr, env.createEvalContext(row, parent))) === true;
  const inputs = tables.map((table, index) => {
    const local = predicates.filter((predicate) => [...predicate.refs].every((ref) => ref === index));
    return scan(table, env, parent)
      .map((row, position) => ({ row, position }))
      .filter(({ row }) => local.every(({ expr }) => matches(expr, row)));
  });
  let pending = predicates.filter(({ refs }) => refs.size > 1);
  const selected = new Set<number>();
  type Candidate = { rows: (ScopeRow | undefined)[]; positions: number[] };
  let candidates: Candidate[] = [{ rows: [], positions: [] }];
  const scope = (candidate: Candidate): ScopeRow => ({ cells: candidate.rows.flatMap((row) => row?.cells ?? []) });
  while (selected.size < tables.length) {
    const ready = (refs: Set<number>, index: number): boolean =>
      [...refs].every((ref) => ref === index || selected.has(ref));
    // Prefer a connected input, then the smallest filtered input. Preserve ties by FROM order.
    const choices = inputs
      .map((rows, index) => ({
        index,
        size: rows.length,
        connected: pending.some(({ refs }) => refs.has(index) && ready(refs, index)),
      }))
      .filter(({ index }) => !selected.has(index));
    choices.sort((a, b) => Number(b.connected) - Number(a.connected) || a.size - b.size || a.index - b.index);
    const index = choices[0]!.index;
    const applicable = pending.filter(({ refs }) => ready(refs, index));
    const next: Candidate[] = [];
    for (const candidate of candidates)
      for (const input of inputs[index]!) {
        const joined = { rows: candidate.rows.slice(), positions: candidate.positions.slice() };
        joined.rows[index] = input.row;
        joined.positions[index] = input.position;
        const row = scope(joined);
        if (applicable.every(({ expr }) => matches(expr, row))) next.push(joined);
      }
    candidates = next;
    selected.add(index);
    pending = pending.filter((predicate) => !applicable.includes(predicate));
  }
  // Retain the executor's stable nested-loop row order and original SELECT * column order.
  candidates.sort((a, b) => {
    for (let i = 0; i < tables.length; i++) {
      const order = a.positions[i]! - b.positions[i]!;
      if (order) return order;
    }
    return 0;
  });
  return candidates.map(scope);
}
