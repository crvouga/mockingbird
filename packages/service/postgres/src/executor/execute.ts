import { executeExplain } from "./explain.ts";
import { createCollation } from "../types/collation.ts";
import { flushDeferredKeys } from "../constraints/enforce.ts";
import type { AlterTableStmt, Statement } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import { flushConstraintTriggers, setConstraints } from "./triggers.ts";
// side effect: registers the pg_catalog / information_schema builder
import "../schema/catalog-tables.ts";
import "./triggers-exec.ts";
import { EngineCtx } from "../expressions/context.ts";
import { syncIndexCatalog } from "../schema/index-catalog.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import { beforeStatement } from "../transactions/read-only.ts";
import type { TypedValue } from "../types/value.ts";
import { executeComment } from "./comment.ts";
import {
  executeAlterEnum,
  executeAlterIndex,
  executeAlterSchema,
  executeAlterSequence,
  executeAlterTable,
  executeAlterView,
  executeCreateDomain,
  executeCreateEnum,
  executeCreateFunction,
  executeCreateIndex,
  executeCreateSchema,
  executeCreateSequence,
  executeCreateTable,
  executeCreateTableAs,
  executeCreateTrigger,
  executeCreateView,
  executeDrop,
  executeRefreshMatView,
  executeTruncate,
} from "./ddl.ts";
import { executeDelete, executeInsert, executeUpdate, withStatementRollback } from "./dml.ts";
import { executeCreateExtension } from "./extensions.ts";
import { executeAnalyze, executeReindex } from "./maintenance.ts";
import { dispatch692 } from "./ext-692.ts";
import { ddlCommandTag, withEventTriggers } from "./event-triggers.ts";
import { executeMerge } from "./merge.ts";
import { executeDo } from "./plpgsql.ts";
import { executeCall } from "./call.ts";
import { commandResult, type ExecEnv, type ExecResult, relationResult } from "./relation.ts";
import { executeSelectStmt, setStatementRunner } from "./select.ts";
import { newStatementCache } from "./subquery-plan.ts";
import {
  executeCopy,
  executeDeallocate,
  executeExecute,
  executePrepare,
  executeReset,
  executeSet,
  executeShow,
  executeTransaction,
  txManagerFor,
} from "./session.ts";

/** Statements that can add, move, rename or drop a table, and so the indexes that follow it. */
const RESHAPES_TABLES: ReadonlySet<Statement["type"]> = new Set([
  "create_table",
  "create_table_as",
  "alter_table",
  "alter_schema",
  "drop",
]);

/**
 * ALTER TABLE actions that only change metadata and check everything before they change
 * anything. One of them alone cannot leave a half-applied statement, so it runs without the
 * statement snapshot, which copies the table's rows.
 */
const SELF_CONTAINED_ALTER_ACTIONS: ReadonlySet<AlterTableStmt["actions"][number]["kind"]> = new Set([
  "set_default",
  "drop_default",
  "set_not_null",
  "drop_not_null",
  "set_storage",
  "set_logged",
  "owner_to",
  "reloptions",
]);

function alterTableIsSelfContained(stmt: AlterTableStmt): boolean {
  const [action] = stmt.actions;
  return stmt.actions.length === 1 && action !== undefined && SELF_CONTAINED_ALTER_ACTIONS.has(action.kind);
}

/** Statements whose subqueries and catalog scans share one per-statement memo (#765). */
const MEMOIZED_STATEMENTS: ReadonlySet<Statement["type"]> = new Set(["select", "insert", "update", "delete", "merge"]);

/** Execute one parsed statement against `state` (inside the event triggers it fires, if any). */
export function executeStatement(env0: ExecEnv, stmt: Statement): ExecResult {
  // every statement starts a fresh memo: what an earlier statement changed is always seen
  const env: ExecEnv = MEMOIZED_STATEMENTS.has(stmt.type)
    ? { ...env0, stmtCache: newStatementCache() }
    : { ...env0, stmtCache: undefined };
  if (env.ctx.state.catalogExt.eventTriggers.size > 0 && ddlCommandTag(stmt) !== null) {
    // an event trigger's error takes back the command
    return withStatementRollback(env, () => withEventTriggers(env, stmt, () => executeStatementCore(env, stmt)));
  }
  return executeStatementCore(env, stmt);
}

function executeStatementCore(env: ExecEnv, stmt: Statement): ExecResult {
  beforeStatement(env.ctx.state, txManagerFor(env.ctx.state), stmt);
  if (!RESHAPES_TABLES.has(stmt.type)) {
    if (stmt.type === "insert" || stmt.type === "update" || stmt.type === "delete" || stmt.type === "merge") {
      const flush =
        env.ctx.state.pendingTriggers.length > 0 ||
        env.ctx.state.findTable(stmt.table)?.triggers.some((t) => t.constraint) === true;
      // The statement's implicit savepoint (O(1), #710) is taken before the target table is
      // resolved, so a failing row also takes back the rows the statement wrote before it.
      return withStatementRollback(env, () => {
        const result = dispatchStatement(env, stmt);
        if (flush) flushConstraintTriggers(env.ctx.state);
        flushDeferredKeys(env.ctx.state);
        return result;
      });
    }
    return dispatchStatement(env, stmt);
  }
  try {
    return dispatchStatement(env, stmt);
  } finally {
    // also after a failure: an ALTER TABLE that fails midway has applied its earlier actions
    syncIndexCatalog(env.ctx.state);
  }
}

function dispatchStatement(env: ExecEnv, stmt: Statement): ExecResult {
  switch (stmt.type) {
    case "select":
      return relationResult(executeSelectStmt(env, stmt), "SELECT");
    case "insert":
      return executeInsert(env, stmt, true);
    case "update":
      return executeUpdate(env, stmt, true);
    case "delete":
      return executeDelete(env, stmt);
    case "merge":
      return executeMerge(env, stmt, true);
    case "create_collation":
      createCollation(env.ctx, stmt);
      return commandResult("CREATE COLLATION", 0);
    case "prepare_transaction":
      if (!env.ctx.state.inTransaction) return commandResult("PREPARE TRANSACTION", 0);
      throw pgError("misuse", "prepared transactions are disabled", "55000");
    case "create_table":
      return executeCreateTable(env, stmt);
    case "create_table_as":
      return executeCreateTableAs(env, stmt);
    case "create_index":
      return executeCreateIndex(env, stmt);
    case "create_view":
      return executeCreateView(env, stmt);
    case "create_sequence":
      return executeCreateSequence(env, stmt);
    case "alter_sequence":
      return executeAlterSequence(env, stmt);
    case "create_schema":
      return executeCreateSchema(env, stmt);
    case "create_extension":
      return executeCreateExtension(env, stmt);
    case "create_enum":
      return executeCreateEnum(env, stmt);
    case "alter_enum":
      return executeAlterEnum(env, stmt);
    case "create_domain":
      return executeCreateDomain(env, stmt);
    case "create_function":
      return executeCreateFunction(env, stmt);
    case "create_trigger":
      return executeCreateTrigger(env, stmt);
    case "alter_table":
      // every action of one ALTER TABLE applies, or none does
      return alterTableIsSelfContained(stmt)
        ? executeAlterTable(env, stmt)
        : withStatementRollback(env, () => executeAlterTable(env, stmt));
    case "alter_view":
      return executeAlterView(env, stmt);
    case "alter_index":
      return executeAlterIndex(env, stmt);
    case "alter_schema":
      return executeAlterSchema(env, stmt);
    case "drop":
      return withStatementRollback(env, () => executeDrop(env, stmt));
    case "truncate":
      return executeTruncate(env, stmt);
    case "refresh_materialized_view":
      return executeRefreshMatView(env, stmt);
    case "transaction":
      return executeTransaction(env, stmt);
    case "set_constraints":
      setConstraints(env.ctx.state, stmt);
      return commandResult("SET CONSTRAINTS", 0);
    case "set":
      return executeSet(env, stmt);
    case "show":
      return executeShow(env, stmt);
    case "reset":
      return executeReset(env, stmt);
    case "prepare":
      return executePrepare(env, stmt);
    case "execute":
      return executeExecute(env, stmt);
    case "deallocate":
      return executeDeallocate(env, stmt);
    case "explain":
      return executeExplain(env, stmt);
    case "copy":
      return executeCopy(env, stmt);
    case "comment":
      return executeComment(env, stmt);
    case "analyze":
      return executeAnalyze(env, stmt);
    case "reindex":
      return executeReindex(env, stmt);
    case "no_op":
      return commandResult(stmt.what.toUpperCase(), 0);
    case "do":
      return executeDo(env, stmt.language, stmt.body);
    case "call":
      return executeCall(env, stmt);
    case "declare_cursor":
    case "fetch":
    case "close_cursor":
    case "create_role":
    case "alter_role":
    case "drop_role":
    case "grant_role":
    case "grant":
    case "role_utility":
    case "create_policy":
    case "alter_policy":
    case "create_composite_type":
    case "alter_composite_type":
    case "create_event_trigger":
    case "alter_event_trigger":
      return dispatch692(env, stmt);
    default: {
      const t: never = stmt;
      throw pgError("internal", `unhandled statement type ${(t as { type: string }).type}`);
    }
  }
}

setStatementRunner(executeStatement);

/** Fresh execution environment for one top-level statement. */
export function makeEnv(state: DatabaseState, params: TypedValue[] | null = null): ExecEnv {
  return { ctx: new EngineCtx(state), params, ctes: new Map(), outer: null };
}

export type { ExecEnv, ExecResult };
