export type RowLockMode = "key_share" | "row_share" | "no_key_update" | "update";
export type RelationLockMode =
  | "AccessShareLock"
  | "RowShareLock"
  | "RowExclusiveLock"
  | "ShareUpdateExclusiveLock"
  | "ShareLock"
  | "ShareRowExclusiveLock"
  | "ExclusiveLock"
  | "AccessExclusiveLock";
export type LockMode = "exclusive" | "share" | RowLockMode | RelationLockMode;
const relations: Record<RelationLockMode, readonly RelationLockMode[]> = {
  AccessShareLock: ["AccessExclusiveLock"],
  RowShareLock: ["ExclusiveLock", "AccessExclusiveLock"],
  RowExclusiveLock: ["ShareLock", "ShareRowExclusiveLock", "ExclusiveLock", "AccessExclusiveLock"],
  ShareUpdateExclusiveLock: [
    "ShareUpdateExclusiveLock",
    "ShareLock",
    "ShareRowExclusiveLock",
    "ExclusiveLock",
    "AccessExclusiveLock",
  ],
  ShareLock: [
    "RowExclusiveLock",
    "ShareUpdateExclusiveLock",
    "ShareRowExclusiveLock",
    "ExclusiveLock",
    "AccessExclusiveLock",
  ],
  ShareRowExclusiveLock: [
    "RowExclusiveLock",
    "ShareUpdateExclusiveLock",
    "ShareLock",
    "ShareRowExclusiveLock",
    "ExclusiveLock",
    "AccessExclusiveLock",
  ],
  ExclusiveLock: [
    "RowShareLock",
    "RowExclusiveLock",
    "ShareUpdateExclusiveLock",
    "ShareLock",
    "ShareRowExclusiveLock",
    "ExclusiveLock",
    "AccessExclusiveLock",
  ],
  AccessExclusiveLock: [
    "AccessShareLock",
    "RowShareLock",
    "RowExclusiveLock",
    "ShareUpdateExclusiveLock",
    "ShareLock",
    "ShareRowExclusiveLock",
    "ExclusiveLock",
    "AccessExclusiveLock",
  ],
};
const rows: Record<RowLockMode, readonly RowLockMode[]> = {
  key_share: ["update"],
  row_share: ["no_key_update", "update"],
  no_key_update: ["row_share", "no_key_update", "update"],
  update: ["key_share", "row_share", "no_key_update", "update"],
};
export const conflicts = (a: LockMode, b: LockMode): boolean => {
  if (a in relations) return relations[a as RelationLockMode].includes(b as RelationLockMode);
  if (a in rows) return rows[a as RowLockMode].includes(b as RowLockMode);
  return !(a === "share" && b === "share");
};
