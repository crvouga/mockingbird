import { PG_STAT_STATEMENTS_VIEWS, pgStatStatementsSchema } from "../functions/pg-stat-statements.ts";
import type { DatabaseState } from "../storage/database-state.ts";

/**
 * Whether `schema.name` is a view an installed extension owns. Such views are not catalog
 * objects: they are materialized from engine state when queried (`extensionViewRelation`).
 */
export function isExtensionView(state: DatabaseState, schema: string, name: string): boolean {
  if (name === "hypopg_list_indexes") return schema === "public" && state.catalogExtensions.has("hypopg");
  if (!PG_STAT_STATEMENTS_VIEWS.includes(name)) return false;
  return pgStatStatementsSchema(state) === schema;
}
