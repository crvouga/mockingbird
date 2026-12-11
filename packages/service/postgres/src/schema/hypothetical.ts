import { pgError } from "../errors/error.ts";
import type { Relation } from "../executor/relation.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { parse } from "../parser/index.ts";
import type { IndexMeta } from "../storage/database-state.ts";

export function requireHypopg(ctx: EngineCtx, name: string): void {
  if (!ctx.state.catalogExtensions.has("hypopg"))
    throw pgError("undefined_function", `function ${name} does not exist`, "42883");
}
export function createHypotheticalIndex(ctx: EngineCtx, sql: string): IndexMeta {
  requireHypopg(ctx, "hypopg_create_index(text)");
  const statements = parse(sql);
  const stmt = statements[0];
  if (statements.length !== 1 || stmt?.type !== "create_index")
    throw pgError(
      "feature_not_supported",
      "hypopg accepts one CREATE INDEX statement per call in this engine",
      "0A000",
    );
  if (
    stmt.concurrently ||
    stmt.columns.some((c) => c.expr.type !== "colref" || c.opclass) ||
    !["btree", "hash"].includes(stmt.using ?? "btree")
  )
    throw pgError("feature_not_supported", "hypopg supports simple-column btree and hash indexes", "0A000");
  const table = ctx.state.requireTable(stmt.table);
  const columns = stmt.columns.map((c) => {
    const column = c.expr.type === "colref" ? c.expr.parts.at(-1)! : "";
    if (table.columnIndex(column) === -1)
      throw pgError("undefined_column", `column "${column}" does not exist`, "42703");
    return { column, expr: null, dir: c.dir ?? "asc", nulls: c.nulls ?? (c.dir === "desc" ? "first" : "last") };
  });
  for (const column of stmt.include)
    if (table.columnIndex(column) === -1)
      throw pgError("undefined_column", `column "${column}" does not exist`, "42703");
  let oid = 4000000000;
  while (ctx.state.hypotheticalIndexes.has(oid)) oid++;
  const method = stmt.using ?? "btree";
  const index: IndexMeta = {
    oid,
    name: `<${oid}>${method}_${table.name}_${columns.map((c) => c.column).join("_")}`,
    schema: table.schema,
    table: table.name,
    tableOid: table.oid,
    unique: stmt.unique,
    method,
    columns,
    where: stmt.where,
    nullsNotDistinct: stmt.nullsNotDistinct,
    isConstraint: false,
    include: stmt.include,
  };
  ctx.state.hypotheticalIndexes.set(oid, index);
  return index;
}
export function hypotheticalIndexesRelation(ctx: EngineCtx): Relation {
  return {
    columns: (
      [
        ["indexrelid", "oid"],
        ["index_name", "text"],
        ["schema_name", "name"],
        ["table_name", "name"],
        ["am_name", "name"],
      ] as const
    ).map(([name, type]) => ({ name, type, table: "hypopg_list_indexes" })),
    rows: [...ctx.state.hypotheticalIndexes.values()].map((i) => [
      i.oid!,
      i.name,
      i.schema,
      i.table,
      i.method ?? "btree",
    ]),
  };
}
