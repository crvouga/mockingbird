import { PostgresError } from "../errors/error.ts";
import type { DatabaseState, TableData } from "../storage/database-state.ts";
import type { Datum } from "../types/value.ts";

export const serializationFailure = (dependencies = false): PostgresError =>
  new PostgresError(
    "internal",
    dependencies
      ? "could not serialize access due to read/write dependencies among transactions"
      : "could not serialize access due to concurrent update",
    "40001",
  );

export function capture(state: DatabaseState): DatabaseState {
  state.freezeShared();
  return state.cloneShallow();
}

export type TableChange = { before?: TableData; after?: TableData; removed: Datum[][]; added: Datum[][] };
export function tableChanges(before: DatabaseState, after: DatabaseState): TableChange[] {
  const changes: TableChange[] = [];
  for (const name of new Set([...before.schemas.keys(), ...after.schemas.keys()])) {
    const a = before.schemas.get(name),
      b = after.schemas.get(name);
    for (const key of new Set([...(a?.tables.keys() ?? []), ...(b?.tables.keys() ?? [])])) {
      const old = a?.tables.get(key),
        next = b?.tables.get(key);
      if (old === next) continue;
      const oldRows = old?.serializationRows() ?? [],
        nextRows = next?.serializationRows() ?? [];
      const olds = new Set(oldRows),
        news = new Set(nextRows);
      changes.push({
        before: old,
        after: next,
        removed: oldRows.filter((row) => !news.has(row)),
        added: nextRows.filter((row) => !olds.has(row)),
      });
    }
  }
  return changes;
}

/** Apply concrete tuples/catalog objects, never SQL or volatile expressions, to a new committed view. */
export function mergeWorkspace(base: DatabaseState, work: DatabaseState, committed: DatabaseState): DatabaseState {
  const merged = capture(committed);
  for (const schemaName of new Set([...base.schemas.keys(), ...work.schemas.keys()])) {
    const old = base.schemas.get(schemaName),
      next = work.schemas.get(schemaName);
    if (!next) {
      if (old) merged.schemas.delete(schemaName);
      continue;
    }
    if (!old) {
      merged.schemas.set(schemaName, next.cloneShallow());
      continue;
    }
    let dest = merged.schemas.get(schemaName);
    if (!dest) throw serializationFailure();
    dest = dest.cloneShallow();
    merged.schemas.set(schemaName, dest);
    for (const field of ["views", "sequences", "enums", "domains", "functions", "indexes"] as const) {
      const a = old[field] as Map<string, unknown>,
        b = next[field] as Map<string, unknown>;
      const out = dest[field] as Map<string, unknown>;
      for (const key of new Set([...a.keys(), ...b.keys()])) {
        if (a.get(key) === b.get(key)) continue;
        if (b.has(key)) {
          if (field === "sequences" && a.has(key)) {
            const current = committed.schemas.get(schemaName)?.sequences.get(key);
            const updated = next.sequences.get(key)!;
            out.set(
              key,
              current?.oid === updated.oid
                ? { ...updated, lastValue: current.lastValue, isCalled: current.isCalled, logCount: current.logCount }
                : updated,
            );
          } else out.set(key, b.get(key));
        } else out.delete(key);
      }
    }
  }
  for (const { before, after, removed, added } of tableChanges(base, work)) {
    const table = after ?? before!;
    const schema = merged.schemas.get(table.schema);
    if (!schema) continue;
    if (!after) {
      schema.tables.delete(table.name);
      continue;
    }
    if (!before) {
      schema.tables.set(table.name, after.untrackedFork());
      continue;
    }
    const current = committed.schemas.get(table.schema)?.tables.get(table.name);
    if (!current || current.oid !== before.oid) throw serializationFailure();
    const currentRows = current.serializationRows();
    const currentSet = new Set(currentRows);
    if (removed.some((row) => !currentSet.has(row))) throw serializationFailure();
    const deleted = new Set(removed);
    const copy = after.untrackedFork();
    copy.rows = [...currentRows.filter((row) => !deleted.has(row)), ...added];
    copy.indexStores = null;
    // Tuples and their xmin maps are shared; merge both writers' row metadata.
    copy.rowXmins = new WeakMap(
      copy.serializationRows().map((row) => [row, after.rowXmins.get(row) ?? current.rowXmins.get(row) ?? 2]),
    );
    schema.tables.set(table.name, copy);
  }
  if (base.defaultCollation !== work.defaultCollation) merged.defaultCollation = work.defaultCollation;
  for (const [name, value] of work.collations)
    if (base.collations.get(name) !== value) merged.collations.set(name, value);
  for (const name of base.collations.keys()) if (!work.collations.has(name)) merged.collations.delete(name);
  for (const name of work.catalogExtensions) if (!base.catalogExtensions.has(name)) merged.catalogExtensions.add(name);
  for (const name of base.catalogExtensions)
    if (!work.catalogExtensions.has(name)) merged.catalogExtensions.delete(name);
  for (const [oid, stats] of work.tableStats) if (base.tableStats.get(oid) !== stats) merged.tableStats.set(oid, stats);
  if (base.catalogExt !== work.catalogExt) merged.catalogExt = work.catalogExt;
  merged.changes += work.changes - base.changes;
  merged.mayHaveOnCommitActions ||= work.mayHaveOnCommitActions;
  merged.restoreOidCounter(Math.max(committed.snapshotOidCounter(), work.snapshotOidCounter()));
  merged.xidCounter = Math.max(committed.xidCounter, work.xidCounter);
  return merged;
}

/** Keep session and transaction metadata while adopting refreshed relational state. */
export function refreshWorkspace(base: DatabaseState, work: DatabaseState, committed: DatabaseState): DatabaseState {
  const merged = mergeWorkspace(base, work, committed);
  work.freezeShared();
  work.schemas = merged.schemas;
  work.catalogExt = merged.catalogExt;
  work.collations = merged.collations;
  work.catalogExtensions = merged.catalogExtensions;
  work.defaultCollation = merged.defaultCollation;
  work.tableStats = merged.tableStats;
  work.changes = merged.changes;
  work.restoreOidCounter(merged.snapshotOidCounter());
  return capture(committed);
}

/** Existing sequences are allocated from the database-wide state, independently of commit/rollback. */
export function syncSequences(source: DatabaseState, target: DatabaseState): void {
  for (const schema of source.schemas.values()) {
    for (const sequence of schema.sequences.values()) {
      const found = target.schemas.get(schema.name)?.sequences.get(sequence.name);
      if (!found || found.oid !== sequence.oid) continue;
      const writable = target.ensureWritableSequence(found);
      writable.lastValue = sequence.lastValue;
      writable.isCalled = sequence.isCalled;
      writable.logCount = sequence.logCount;
    }
  }
}
