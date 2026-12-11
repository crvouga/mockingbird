import { catalogRelation } from "../schema/catalog.ts";
import { EngineCtx } from "../expressions/context.ts";
import type { SelectStmt } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import type { DatabaseState, ViewData } from "../storage/database-state.ts";

/** Bind relation references when a view is created, including subqueries and CTE bodies. */
export function viewDependencies(
  state: DatabaseState,
  query: SelectStmt,
): Array<{ schema: string; name: string; oid?: number }> {
  const found = new Map<string, { schema: string; name: string; oid?: number }>();
  const visit = (value: unknown, ctes: ReadonlySet<string>): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, ctes);
      return;
    }
    const node = value as Record<string, unknown>;
    if (node.type === "select") {
      const select = value as SelectStmt;
      const scope = new Set(ctes);
      // CTEs shadow relations only from their own definition onward (all names for RECURSIVE).
      if (select.with?.recursive) for (const cte of select.with.ctes) scope.add(cte.name);
      for (const cte of select.with?.ctes ?? []) {
        visit(cte.query, scope);
        scope.add(cte.name);
      }
      for (const [key, child] of Object.entries(node)) if (key !== "with") visit(child, scope);
      return;
    }
    if (node.type === "from_table") {
      const parts = node.name as string[];
      if (parts.length === 1 && ctes.has(parts[0]!)) return;
      const relation = state.findTable(parts) ?? state.findView(parts);
      if (!relation) {
        const catalog = state.resolveRelationSchema(parts);
        if (catalog && catalogRelation(new EngineCtx(state), catalog.schema, catalog.name)) return;
        throw pgError("undefined_table", `relation "${parts.join(".")}" does not exist`, "42P01");
      }
      found.set(`${relation.schema}.${relation.name}`, {
        schema: relation.schema,
        name: relation.name,
        oid: relation.oid,
      });
      return;
    }
    for (const child of Object.values(node)) visit(child, ctes);
  };
  visit(query, new Set());
  return [...found.values()];
}

/** Check the complete dependency closure before mutating any catalog. */
export function dropDependentViews(
  state: DatabaseState,
  schemaName: string,
  name: string,
  cascade: boolean,
  kind: string,
): void {
  const drops = new Map<string, ViewData>();
  const visit = (schema: string, relation: string): void => {
    const oid = (state.findTable([schema, relation]) ?? state.findView([schema, relation]))?.oid;
    for (const namespace of state.schemas.values())
      for (const view of namespace.views.values()) {
        const key = `${view.schema}.${view.name}`;
        if (drops.has(key)) continue;
        const dependencies = view.dependencies ?? viewDependencies(state, view.query);
        if (
          !dependencies.some((dep) =>
            dep.oid !== undefined ? dep.oid === oid : dep.schema === schema && dep.name === relation,
          )
        )
          continue;
        drops.set(key, view);
        visit(view.schema, view.name);
      }
  };
  visit(schemaName, name);
  if (drops.size && !cascade)
    throw pgError("dependent_objects", `cannot drop ${kind} ${name} because other objects depend on it`, "2BP01");
  for (const view of drops.values()) state.getSchema(view.schema).views.delete(view.name);
}
