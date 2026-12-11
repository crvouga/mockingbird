import { type Token, tokenize } from "../lexer/tokenize.ts";
import { parse } from "../parser/index.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import type { Table } from "../storage/table.ts";

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function mentionsTable(node: unknown, table: string): boolean {
  if (!node || typeof node !== "object") return false;
  const value = node as Record<string, unknown>;
  if (value.type === "table" && String(value.name).toLowerCase() === table) return true;
  if (["insert", "update", "delete"].includes(String(value.type)) && String(value.table).toLowerCase() === table)
    return true;
  return Object.values(value).some((child) =>
    Array.isArray(child) ? child.some((part) => mentionsTable(part, table)) : mentionsTable(child, table),
  );
}

function renameSql(
  sql: string,
  oldName: string,
  newName: string,
  tableRename: boolean,
  tableName: string,
  referenceOnly = false,
  quoteNew = false,
): string {
  const aliases = new Set([tableName, "old", "new"]);
  const collectAliases = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const value = node as Record<string, unknown>;
    if (value.type === "table" && String(value.name).toLowerCase() === tableName && typeof value.alias === "string")
      aliases.add(value.alias.toLowerCase());
    for (const child of Object.values(value))
      if (Array.isArray(child)) child.forEach(collectAliases);
      else collectAliases(child);
  };
  collectAliases(parse(sql)[0]);
  const tokens = tokenize(sql);
  const object = tokens.findIndex((token) => ["TABLE", "VIEW", "TRIGGER", "INDEX"].includes(token.kind)) + 1;
  const edits: { start: number; end: number; text: string }[] = [];
  let inReference = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.kind === "REFERENCES") inReference = tokens[i + 1]?.value.toLowerCase() === tableName;
    if (tokens[i]?.kind === "RPAREN") inReference = false;
    const token = tokens[i]!;
    if (token.kind === "STRING" || token.value.toLowerCase() !== oldName.toLowerCase()) continue;
    const previous = tokens[i - 1];
    const next = tokens[i + 1];
    if (tableRename) {
      const reference =
        previous && ["FROM", "JOIN", "UPDATE", "INTO", "REFERENCES", "TABLE", "ON"].includes(previous.kind);
      if (!reference && next?.kind !== "DOT") continue;
      if (i === object && tokens[i - 1]?.kind !== "TABLE") continue;
    } else {
      if (referenceOnly && !inReference) continue;
      if (previous?.kind === "DOT" && !aliases.has(tokens[i - 2]?.value.toLowerCase() ?? "")) continue;
      if (i === object || previous?.kind === "AS" || next?.kind === "DOT") continue;
      if (previous && ["FROM", "JOIN", "INTO", "REFERENCES", "TABLE", "COLLATE"].includes(previous.kind)) continue;
      if (next?.kind === "LPAREN" && previous?.kind !== "KEY" && previous?.kind !== "UNIQUE") continue;
    }
    const oldText = sql.slice(token.start, token.end);
    const needsQuote = tableRename || quoteNew || /^["`[]/.test(oldText) || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(newName);
    edits.push({ start: token.start, end: token.end, text: needsQuote ? quote(newName) : newName });
  }
  for (const edit of edits.reverse()) sql = sql.slice(0, edit.start) + edit.text + sql.slice(edit.end);
  return sql;
}

/** Reparse rewritten catalog SQL so executable ASTs and introspection stay in sync. */
export function renameSchemaReferences(
  state: DatabaseState,
  table: Table,
  oldName: string,
  newName: string,
  tableRename: boolean,
  alterSql: string | null = null,
): void {
  const alterTokens = alterSql ? tokenize(alterSql) : [];
  const newToken = [...alterTokens].reverse().find((token) => token.value.toLowerCase() === newName.toLowerCase());
  const quoteNew = !!(newToken && /^["`[]/.test(alterSql!.slice(newToken.start, newToken.end)));
  const target = table.name.toLowerCase();
  for (const candidate of state.tables.values()) {
    const referenced = candidate.constraints.some(
      (constraint) => constraint.type === "foreign_key" && constraint.refTable.toLowerCase() === target,
    );
    if (candidate !== table && !referenced) continue;
    if (!candidate.originalSql) continue;
    const writable = state.ensureWritableTable(candidate);
    const sql = renameSql(writable.originalSql!, oldName, newName, tableRename, target, candidate !== table, quoteNew);
    const stmt = parse(sql)[0];
    if (stmt?.type !== "create_table") continue;
    writable.originalSql = sql;
    // Column expressions, CHECKs and foreign-key references all contain executable ASTs.
    writable.constraints = stmt.constraints;
    for (let i = 0; i < stmt.columns.length; i++) {
      const definition = stmt.columns[i]!;
      const column = writable.columns[i];
      if (!column) continue;
      column.name = definition.name;
      column.nameLower = definition.name.toLowerCase();
      const generated = definition.constraints.find((constraint) => constraint.type === "generated");
      if (generated?.type === "generated") column.generated = { expr: generated.expr, stored: generated.stored };
      for (const constraint of definition.constraints) {
        if (constraint.type === "check")
          writable.constraints.push({ type: "check", expr: constraint.expr, name: null });
        if (constraint.type === "references")
          writable.constraints.push({
            type: "foreign_key",
            columns: [definition.name],
            refTable: constraint.table,
            refColumns: constraint.columns,
            onDelete: constraint.onDelete,
            onUpdate: constraint.onUpdate,
            match: constraint.match,
            name: null,
            deferrable: constraint.deferrable,
            initiallyDeferred: constraint.initiallyDeferred,
          });
      }
    }
    writable.rebuildColIndex();
  }
  for (const entry of state.indexes.values()) {
    if (entry.tableName.toLowerCase() !== target || !entry.originalSql) continue;
    const index = state.ensureWritableIndex(entry);
    const sql = renameSql(index.originalSql!, oldName, newName, tableRename, target, false, quoteNew);
    const stmt = parse(sql)[0];
    if (stmt?.type !== "create_index") continue;
    index.originalSql = sql;
    index.columns = stmt.columns;
    index.where = stmt.where;
  }
  for (const [key, view] of state.views) {
    if (!view.originalSql || !mentionsTable(view.select, target)) continue;
    const sql = renameSql(view.originalSql, oldName, newName, tableRename, target, false, quoteNew);
    const stmt = parse(sql)[0];
    if (stmt?.type === "create_view") state.views.set(key, { ...view, select: stmt.select, originalSql: sql });
  }
  for (const [key, trigger] of state.triggers) {
    if (!trigger.originalSql || (trigger.tableName.toLowerCase() !== target && !mentionsTable(trigger.body, target)))
      continue;
    const sql = renameSql(trigger.originalSql, oldName, newName, tableRename, target, false, quoteNew);
    const stmt = parse(sql)[0];
    if (stmt?.type === "create_trigger")
      state.triggers.set(key, {
        ...trigger,
        when: stmt.when,
        body: stmt.body,
        updateColumns: stmt.updateColumns,
        originalSql: sql,
      });
  }
}

/** Remove one top-level CREATE TABLE column definition while retaining surrounding source. */
export function dropColumnSql(sql: string | null, name: string): string | null {
  if (!sql) return sql;
  const tokens = tokenize(sql);
  const open = tokens.findIndex((token) => token.kind === "LPAREN");
  let depth = 0;
  let start = open + 1;
  let preceding: Token = tokens[open]!;
  for (let i = open + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "LPAREN") depth++;
    if (token.kind === "RPAREN" && depth > 0) {
      depth--;
      continue;
    }
    if (depth || (token.kind !== "COMMA" && token.kind !== "RPAREN")) continue;
    if (tokens[start]?.value.toLowerCase() === name.toLowerCase()) {
      if (token.kind === "COMMA") return sql.slice(0, tokens[start]!.start) + sql.slice(tokens[i + 1]!.start);
      return sql.slice(0, preceding.start) + sql.slice(token.start);
    }
    if (token.kind === "RPAREN") break;
    preceding = token;
    start = i + 1;
  }
  return sql;
}
