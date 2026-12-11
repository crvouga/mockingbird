import { CatalogMap, type DatabaseState, type SequenceData } from "../storage/database-state.ts";

/** Capture changed sequence values without visiting unrelated catalog entries. */
export function captureSequenceValues(state: DatabaseState, snapshot: DatabaseState): SequenceData[] {
  const sequences: SequenceData[] = [];
  for (const [name, schema] of state.schemas) {
    const previous = snapshot.schemas.get(name);
    if (!previous) continue;
    for (const change of CatalogMap.of(schema.sequences).changes(CatalogMap.of(previous.sequences))) {
      if (change.deleted) continue;
      const sequence = change.value;
      if (previous.sequences.get(change.key)?.oid === sequence.oid) sequences.push({ ...sequence });
    }
  }
  return sequences;
}
