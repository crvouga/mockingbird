import type { ExplainStmt, Expr, FromItem, SelectBody, SelectStmt } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import { isAggregateName } from "../functions/aggregates.ts";
import { hasScalarFunction } from "../functions/scalar.ts";
import { isSrfName } from "../functions/srf.ts";
import { chooseReadPath } from "../planner/read-path.ts";
import { deparseExpr } from "../sql/deparse.ts";
import { beforeStatement } from "../transactions/read-only.ts";
import type { Datum } from "../types/value.ts";
import type { ExecutionTrace } from "./execution-trace.ts";
import type { ExecEnv, ExecResult, RelColumn } from "./relation.ts";
import { plainTableScan } from "./scan.ts";
import { executeSelectStmt, extractOnEquijoinKeys } from "./select.ts";
import { txManagerFor } from "./session.ts";

type PlanValue = undefined | string | number | boolean | string[] | Plan[];
export interface Plan {
  [key: string]: PlanValue;
  "Node Type": string;
  "Startup Cost": number;
  "Total Cost": number;
  "Plan Rows": number;
  "Plan Width": number;
  Plans?: Plan[];
}
interface Source {
  ast: object;
  stage: string;
}
const sources = new WeakMap<Plan, Source>();
function node(kind: string, rows: number, cost: number, width: number, source?: Source, children?: Plan[]): Plan {
  const result: Plan = {
    "Node Type": kind,
    "Parallel Aware": false,
    "Async Capable": false,
    "Startup Cost": 0,
    "Total Cost": Math.round(cost * 100) / 100,
    "Plan Rows": Math.max(0, Math.round(rows)),
    "Plan Width": width,
  };
  if (source) sources.set(result, source);
  if (children?.length) result.Plans = children;
  return result;
}
function unsupported(detail: string): never {
  throw pgError("feature_not_supported", `EXPLAIN ${detail} is not implemented`, "0A000");
}
function aggregate(expr: unknown): boolean {
  if (!expr || typeof expr !== "object") return false;
  const e = expr as Expr;
  if (e.type === "func" && isAggregateName(e.name.at(-1)!)) return true;
  return Object.values(expr).some((v) => (Array.isArray(v) ? v.some(aggregate) : aggregate(v)));
}
function hasSrf(expr: unknown): boolean {
  if (!expr || typeof expr !== "object") return false;
  if (Array.isArray(expr)) return expr.some(hasSrf);
  const e = expr as Expr;
  if (e.type === "func" && isSrfName(e.name.at(-1)!)) return true;
  return Object.values(expr).some(hasSrf);
}
function fromColumns(env: ExecEnv, item: FromItem): RelColumn[] {
  if (item.type === "from_table") {
    const table = env.ctx.state.findTable(item.name),
      alias = item.alias ?? item.name.at(-1)!;
    if (table)
      return table.columns.map((c, i) => ({ name: item.colAliases?.[i] ?? c.name, type: c.type.id, table: alias }));
    if (env.ctx.state.findSequence(item.name))
      return [
        { name: "last_value", type: "int8", table: alias },
        { name: "log_cnt", type: "int8", table: alias },
        { name: "is_called", type: "bool", table: alias },
      ];
  }
  if (item.type === "from_join") return [...fromColumns(env, item.left), ...fromColumns(env, item.right)];
  if (item.type === "from_subquery" && item.query.body.type === "select_core") {
    const columns = item.query.body.from.flatMap((i) => fromColumns(env, i));
    return item.query.body.targets.flatMap((t) =>
      t.expr.type === "star"
        ? columns.map((c) => ({ ...c, table: item.alias }))
        : [
            {
              name: t.alias ?? (t.expr.type === "colref" ? t.expr.parts.at(-1)! : "?column?"),
              type: "text",
              table: item.alias,
            },
          ],
    );
  }
  return [];
}
function validateExpression(env: ExecEnv, expr: unknown, columns: RelColumn[]): void {
  if (!expr || typeof expr !== "object") return;
  if (Array.isArray(expr)) {
    for (const e of expr) validateExpression(env, e, columns);
    return;
  }
  const e = expr as Expr;
  if (e.type === "subquery_expr" || e.type === "array_query") unsupported("for expression subqueries");
  if (e.type === "colref") {
    const hits = columns.filter(
      (c) => c.name === e.parts.at(-1) && (e.parts.length === 1 || c.table === e.parts.at(-2)),
    );
    if (!hits.length && !columns.some((c) => e.parts.length === 1 && c.table === e.parts[0]))
      throw pgError("undefined_column", `column "${e.parts.join(".")}" does not exist`, "42703");
    if (hits.length > 1)
      throw pgError("ambiguous_column", `column reference "${e.parts.join(".")}" is ambiguous`, "42702");
    return;
  }
  if (e.type === "func") {
    const name = e.name.at(-1)!;
    if (e.over) unsupported("for window functions");
    if (
      !hasScalarFunction(name) &&
      !isAggregateName(name) &&
      !isSrfName(name) &&
      !env.ctx.state.findFunctions(e.name).length
    )
      throw pgError("undefined_function", `function ${name} does not exist`, "42883");
  }
  for (const child of Object.values(expr)) validateExpression(env, child, columns);
}
function fromPlan(
  env: ExecEnv,
  item: FromItem,
  where: Expr | null,
  order: SelectStmt["orderBy"],
  hypothetical: boolean,
): Plan {
  if (item.type === "from_table") {
    const table = env.ctx.state.findTable(item.name),
      alias = item.alias ?? item.name.at(-1)!;
    if (table) {
      const path = chooseReadPath(env, table, alias, where, order, hypothetical);
      if (!plainTableScan(env, table, item)) unsupported("for partitioned, sampled or row-security scans");
      const plan = node(path.kind, path.rows, path.cost, path.width, { ast: item, stage: "scan" });
      plan["Relation Name"] = table.name;
      plan.Schema = table.schema;
      plan.Alias = alias;
      plan["Startup Cost"] = path.startup;
      if (path.index) {
        if (path.kind === "Bitmap Heap Scan") {
          const bitmap = node("Bitmap Index Scan", path.rows, path.startup, 0, { ast: item, stage: "scan" });
          bitmap["Index Name"] = path.index.name;
          if (where) bitmap["Index Cond"] = deparseExpr(where);
          plan.Plans = [bitmap];
          if (where) plan["Recheck Cond"] = deparseExpr(where);
        } else {
          plan["Index Name"] = path.index.name;
          plan["Scan Direction"] = "Forward";
          if (where) plan["Index Cond"] = deparseExpr(where);
        }
      } else if (where) plan.Filter = deparseExpr(where);
      return plan;
    }
    const sequence = env.ctx.state.findSequence(item.name);
    if (sequence) {
      const p = node("Seq Scan", 1, 1.01, 17, { ast: item, stage: "scan" });
      p["Relation Name"] = sequence.name;
      p.Alias = alias;
      return p;
    }
    const view = env.ctx.state.findView(item.name);
    if (view && !view.materialized) {
      const child = selectPlan(env, view.query, hypothetical);
      return node(
        "Subquery Scan",
        child["Plan Rows"],
        child["Total Cost"],
        child["Plan Width"],
        { ast: item, stage: "scan" },
        [child],
      );
    }
    if (!env.ctx.state.resolveRelationSchema(item.name))
      throw pgError("undefined_table", `relation "${item.name.join(".")}" does not exist`, "42P01");
    unsupported("for virtual catalogs and materialized views");
  }
  if (item.type === "from_subquery") {
    const child = selectPlan(env, item.query, hypothetical),
      p = node(
        "Subquery Scan",
        child["Plan Rows"],
        child["Total Cost"],
        child["Plan Width"],
        { ast: item, stage: "scan" },
        [child],
      );
    if (item.alias) p.Alias = item.alias;
    return p;
  }
  if (item.type === "from_func") {
    const p = node("Function Scan", 1000, 10, 8, { ast: item, stage: "scan" });
    p["Function Name"] = item.call.type === "func" ? item.call.name.at(-1)! : "rows from";
    return p;
  }
  if (item.type === "from_join") {
    const left = fromPlan(env, item.left, null, [], hypothetical),
      right = fromPlan(env, item.right, null, [], hypothetical);
    const leftColumns = fromColumns(env, item.left),
      rightColumns = fromColumns(env, item.right);
    if (!leftColumns.length || !rightColumns.length) unsupported("joins with dynamic source columns");
    const hash =
      item.kind !== "cross" &&
      (Boolean(item.using?.length) ||
        (item.natural && leftColumns.some((c) => rightColumns.some((r) => r.name === c.name))) ||
        (item.on &&
          extractOnEquijoinKeys(item.on, { columns: leftColumns, rows: [] }, { columns: rightColumns, rows: [] })));
    const rows = hash ? Math.max(left["Plan Rows"], right["Plan Rows"]) : left["Plan Rows"] * right["Plan Rows"];
    const p = node(
      hash ? "Hash Join" : "Nested Loop",
      rows,
      left["Total Cost"] + right["Total Cost"] + rows * 0.01,
      left["Plan Width"] + right["Plan Width"],
      { ast: item, stage: "scan" },
      [left, right],
    );
    p["Join Type"] = item.kind === "cross" ? "Inner" : item.kind[0]!.toUpperCase() + item.kind.slice(1);
    if (item.on) p[hash ? "Hash Cond" : "Join Filter"] = deparseExpr(item.on);
    return p;
  }
  return unsupported("for JSON_TABLE");
}
function bodyPlan(env: ExecEnv, body: SelectBody, order: SelectStmt["orderBy"], hypothetical: boolean): Plan {
  if (body.type === "values")
    return node("Values Scan", body.rows.length, body.rows.length * 0.01, (body.rows[0]?.length ?? 0) * 8, {
      ast: body,
      stage: "body",
    });
  if (body.type === "setop") {
    const left = bodyPlan(env, body.left, [], hypothetical),
      right = bodyPlan(env, body.right, [], hypothetical);
    return node(
      body.op === "union" && body.all ? "Append" : "SetOp",
      left["Plan Rows"] + right["Plan Rows"],
      left["Total Cost"] + right["Total Cost"],
      left["Plan Width"],
      { ast: body, stage: "body" },
      [left, right],
    );
  }
  const columns = body.from.flatMap((item) => fromColumns(env, item));
  if (columns.length || body.from.length === 0) {
    for (const target of body.targets) validateExpression(env, target.expr, columns);
    validateExpression(env, body.where, columns);
    validateExpression(env, body.having, columns);
  }
  if (body.windows.length) unsupported("for window functions");
  if (body.from.length > 1) unsupported("for implicit multi-relation joins");
  let plan = body.from.length
    ? fromPlan(env, body.from[0]!, body.where, order, hypothetical)
    : node("Result", 1, 0.01, body.targets.length * 8, { ast: body, stage: "filtered" });
  // The scan's WHERE output, as opposed to the index's candidate tuple count.
  if (body.from.length === 1 && body.from[0]!.type === "from_table")
    sources.set(plan, { ast: body, stage: "filtered" });
  if (body.groupBy || body.targets.some((t) => aggregate(t.expr)) || body.having) {
    plan = node(
      "Aggregate",
      body.groupBy ? Math.max(1, Math.round(Math.sqrt(plan["Plan Rows"]))) : 1,
      plan["Total Cost"] + plan["Plan Rows"] * 0.01,
      body.targets.length * 8,
      { ast: body, stage: "projected" },
      [plan],
    );
    plan.Strategy = body.groupBy ? "Hashed" : "Plain";
    plan["Partial Mode"] = "Simple";
  }
  if (body.targets.some((t) => hasSrf(t.expr)))
    plan = node(
      "ProjectSet",
      Math.max(1, plan["Plan Rows"]) * 1000,
      plan["Total Cost"] + 10,
      plan["Plan Width"],
      { ast: body, stage: "projected" },
      [plan],
    );
  if (order.length) {
    plan = node(
      "Sort",
      plan["Plan Rows"],
      plan["Total Cost"] + Math.log2(Math.max(2, plan["Plan Rows"])) * plan["Plan Rows"] * 0.0025,
      plan["Plan Width"],
      { ast: body, stage: "projected" },
      [plan],
    );
    plan["Sort Key"] = order.map((o) => `${deparseExpr(o.expr)}${o.dir === "desc" ? " DESC" : ""}`);
  }
  if (body.distinct)
    plan = node(
      "Unique",
      plan["Plan Rows"],
      plan["Total Cost"] + plan["Plan Rows"] * 0.005,
      plan["Plan Width"],
      { ast: body, stage: "distinct" },
      [plan],
    );
  return plan;
}
function selectPlan(env: ExecEnv, stmt: SelectStmt, hypothetical: boolean): Plan {
  if (stmt.with) unsupported("for WITH queries");
  let plan = bodyPlan(env, stmt.body, stmt.orderBy, hypothetical);
  if (stmt.body.type !== "select_core" && stmt.orderBy.length) {
    plan = node(
      "Sort",
      plan["Plan Rows"],
      plan["Total Cost"] + plan["Plan Rows"] * 0.01,
      plan["Plan Width"],
      { ast: stmt, stage: "result" },
      [plan],
    );
    plan["Sort Key"] = stmt.orderBy.map((o) => deparseExpr(o.expr));
  }
  if (stmt.limit || stmt.offset) {
    const limit = stmt.limit?.type === "number_lit" ? Math.max(0, Number(stmt.limit.raw)) : plan["Plan Rows"];
    plan = node(
      "Limit",
      Math.min(limit, plan["Plan Rows"]),
      plan["Total Cost"],
      plan["Plan Width"],
      { ast: stmt, stage: "result" },
      [plan],
    );
  }
  return plan;
}
function actual(plan: Plan, trace: ExecutionTrace, timing: boolean): void {
  const source = sources.get(plan),
    sample = source ? trace.get(source.ast)?.get(source.stage) : undefined;
  if (sample) {
    plan["Actual Rows"] = sample.rows / sample.loops;
    plan["Actual Loops"] = sample.loops;
    if (timing) {
      plan["Actual Startup Time"] = Math.round((sample.milliseconds / sample.loops) * 1000) / 1000;
      plan["Actual Total Time"] = plan["Actual Startup Time"];
    }
  }
  for (const child of plan.Plans ?? []) actual(child, trace, timing);
}
function omitCosts(plan: Plan): void {
  for (const key of ["Startup Cost", "Total Cost", "Plan Rows", "Plan Width"]) delete plan[key];
  for (const child of plan.Plans ?? []) omitCosts(child);
}
function textPlan(plan: Plan, analyze: boolean, depth = 0): string[] {
  let line = "  ".repeat(depth) + (depth ? "->  " : "") + plan["Node Type"];
  if (plan["Index Name"]) line += ` using ${plan["Index Name"]}`;
  if (plan["Relation Name"]) line += ` on ${plan["Relation Name"]}`;
  if (plan["Total Cost"] !== undefined)
    line += `  (cost=${Number(plan["Startup Cost"]).toFixed(2)}..${Number(plan["Total Cost"]).toFixed(2)} rows=${plan["Plan Rows"]} width=${plan["Plan Width"]})`;
  if (analyze && plan["Actual Rows"] !== undefined)
    line += ` (actual rows=${plan["Actual Rows"]} loops=${plan["Actual Loops"]})`;
  const lines = [line];
  for (const key of ["Filter", "Index Cond", "Recheck Cond", "Sort Key", "Hash Cond", "Join Filter"])
    if (plan[key] !== undefined)
      lines.push(
        "  ".repeat(depth + 1) + `${key}: ${Array.isArray(plan[key]) ? (plan[key] as string[]).join(", ") : plan[key]}`,
      );
  for (const child of plan.Plans ?? []) lines.push(...textPlan(child, analyze, depth + 1));
  return lines;
}
function xml(value: unknown, key: string): string {
  const tag = key.replaceAll(" ", "-");
  const escape = (v: unknown) => String(v).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (Array.isArray(value)) return `<${tag}>${value.map((v) => xml(v, "Plan")).join("")}</${tag}>`;
  if (value !== null && typeof value === "object")
    return `<${tag}>${Object.entries(value)
      .map(([k, v]) => xml(v, k))
      .join("")}</${tag}>`;
  return `<${tag}>${escape(value)}</${tag}>`;
}
export function executeExplain(env: ExecEnv, stmt: ExplainStmt): ExecResult {
  if (stmt.analyze) beforeStatement(env.ctx.state, txManagerFor(env.ctx.state), stmt.query);
  if (stmt.buffers) unsupported("BUFFERS (the portable engine has no PostgreSQL buffer pool)");
  if (stmt.query.type !== "select") unsupported(`for ${stmt.query.type}`);
  if (stmt.timing && !stmt.analyze)
    throw pgError("invalid_parameter_value", "EXPLAIN option TIMING requires ANALYZE", "22023");
  const start = performance.now(),
    plan = selectPlan(env, stmt.query, !stmt.analyze),
    planning = performance.now() - start;
  if (stmt.verbose && stmt.query.body.type === "select_core")
    plan.Output = stmt.query.body.targets.map((t) => deparseExpr(t.expr));
  const document: Record<string, unknown> = { Plan: plan };
  if (stmt.analyze) {
    const trace: ExecutionTrace = new Map();
    const begin = performance.now(),
      result = executeSelectStmt({ ...env, executionTrace: trace }, stmt.query),
      elapsed = performance.now() - begin;
    actual(plan, trace, stmt.timing !== false);
    plan["Actual Rows"] = result.rows.length;
    plan["Actual Loops"] = 1;
    if (stmt.timing !== false) {
      plan["Actual Startup Time"] = Math.round(elapsed * 1000) / 1000;
      plan["Actual Total Time"] = plan["Actual Startup Time"];
    }
    if (stmt.summary !== false) {
      document["Planning Time"] = Math.round(planning * 1000) / 1000;
      document["Execution Time"] = Math.round(elapsed * 1000) / 1000;
    }
  }
  if (stmt.costs === false) omitCosts(plan);
  const format = stmt.format ?? "text";
  let rows: Datum[][],
    type = "text";
  if (format === "json") {
    rows = [[JSON.stringify([document])]];
    type = "json";
  } else if (format === "yaml")
    rows = [[JSON.stringify([document], null, 2)]]; // JSON is a YAML 1.2 document.
  else if (format === "xml") {
    rows = [[`<explain xmlns="http://www.postgresql.org/2009/explain">${xml(document, "Query")}</explain>`]];
    type = "xml";
  } else rows = textPlan(plan, stmt.analyze).map((s) => [s]);
  return { columns: [{ name: "QUERY PLAN", type }], rows, command: "EXPLAIN", rowCount: rows.length };
}
