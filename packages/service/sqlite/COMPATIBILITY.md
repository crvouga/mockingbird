# Compatibility

Goal: **full SQLite3 SQL dialect behavioral parity** as a drop-in for the same statements against the reference oracle. Compatibility is proven by the differential contract suite and the fail-closed gate:

```bash
bun run test:sqlite-compat
```

See [COMPATIBILITY-AUDIT.md](COMPATIBILITY-AUDIT.md) for the latest evidence-based audit report.

Reference oracle: **SQLite 3.51.0** (`bun:sqlite`; platform Bun builds may report **3.53.0**, **3.53.2**, **3.53.4**, **3.54.0**, or **3.54.1** — see 𝔇 `oracle-platform-sqlite-version`). Inventory: `bun run inventory`. Construct catalog: `bun run scenarios` → [`compat/scenarios.ts`](compat/scenarios.ts). Divergences: [`compat/divergences.json`](compat/divergences.json). Requirements matrix: `bun run requirements` → `compat/requirements.json` + `compat/coverage.json`.

## Proof surface (Phase 1)

Differential tests compare a **B-tuple**: each result cell as its SQL storage class and `quote()` text, positional values, column names, error category / sqliteCode / exact message (only driver class prefixes and whitespace are normalized), `changes`, `total_changes`, `lastInsertRowid`, and autocommit, plus a **logical Dump** (`sqlite_master` names, `table_info`, row payloads with per-column `typeof`, `sqlite_sequence`, selected pragmas).

A catalog ID appearing in a test file is **not** proof by itself. Cases whose SQL is `SELECT 1 AS v` are **smoke**; [`compat/smoke-baseline.json`](compat/smoke-baseline.json) ratchets that list downward. Generated matrices live under [`tests/contract/matrices/`](tests/contract/matrices/). Observed mem≠oracle diffs must be `known-divergence(id)` from 𝔇 or **FAILURE** — unexplained diffs are not allowed.

Intentional differences are finite and machine-readable in `compat/divergences.json` (SQLM snapshots, seeded `random()`/`now`, ATTACH empty schema, EXPLAIN stubs, INDEXED BY discarded, MATERIALIZED hint ignored, FTS shadow counters, compile_options/function_list, `-0`, JS API extras, snapshot exclusions).

## Status vocabulary

| Status | Meaning |
| --- | --- |
| **VERIFIED** | Differential contracts (+ fuzz where applicable) cover happy path **and** meaningful edges vs oracle |
| **PARTIALLY VERIFIED** | Implemented; coverage thin or known edges remain |
| **UNSUPPORTED** | Missing from SQL surface (must fail loud; gate fails if oracle-exposed) |
| **NOT APPLICABLE** | Outside the in-memory dialect surface (C API, on-disk `.sqlite`, VFS/pager/WAL) |

## Scope 3 bound

Anything a SQLite application can invoke through SQL against this Bun/SQLite **3.51.0** build must match oracle observable behavior, except:

1. **Snapshot format** — custom binary codec (`SQLM`), not the on-disk SQLite database file format (logical state still round-trips).
2. **Deterministic `random()` / `'now'`** — seeded PRNG and fixed clock by default (injectable).
3. **NOT APPLICABLE** rows in `compat/coverage.json` (C API, VFS, pager, file locking, etc.).

Oracle builtins (math, string extras, uuid, ieee754, …) and modules (FTS3/4/5, RTREE, Geopoly, dbstat, bytecode, tables_used) are **in scope**.

## Feature matrix (summary)

| Area | Status | Notes |
| --- | --- | --- |
| Core DML / SELECT / joins / CTE / UPSERT / RETURNING | VERIFIED | Contract + fuzz |
| STRICT tables / indexes | VERIFIED | STRICT types; partial + expression indexes; leftmost prefix |
| Expressions / operators / `->` `->>` / row values | VERIFIED | Row-value + precedence contracts |
| Affinity / NULL / COLLATE | VERIFIED | Comparison affinity + collation on GROUP BY/JOIN |
| Constraints / FK / triggers / views / ATTACH | VERIFIED | Deferred FK, composite FK, INSTEAD OF, OR ROLLBACK/FAIL |
| Windows (incl. ntile/cume_dist/percent_rank) | VERIFIED | EXCLUDE; GROUPS/RANGE frames; window FILTER |
| JSON1 / JSONB / TVFs | VERIFIED | |
| Math / string / date extras / uuid / ieee754 | VERIFIED | Scope-3 inventory |
| Geopoly functions / virtual tables | PARTIALLY VERIFIED | Geometry, float32 binary/JSON conversion, predicates, aggregate bounds, logical CRUD, conflicts, rollback and INSERT RETURNING tested on pinned SQLite 3.53.2; physical storage limits below. |
| FTS3 / FTS4 / FTS5 + MATCH | PARTIALLY VERIFIED | Differential FTS suite + fuzz vs 3.51.0; see FTS matrix below. Shadow-table change counters intentionally diverge. |

## FTS compatibility matrix

Reference: **SQLite 3.51.0** (`bun:sqlite`). Inventory: `bun run scripts/fts-oracle-surface.ts` → `compat/fts-oracle-surface.json`.

| Feature | Status |
| --- | --- |
| FTS3 | PARTIALLY VERIFIED |
| FTS4 | PARTIALLY VERIFIED |
| FTS5 | PARTIALLY VERIFIED |
| Virtual table creation (options/tokenizers) | VERIFIED |
| Tokenizers (unicode61/ascii/porter/trigram) | VERIFIED |
| MATCH grammar (AND/OR/NOT/phrase/prefix/NEAR/columns) | VERIFIED |
| Boolean operators | VERIFIED |
| Phrases | VERIFIED |
| Prefix queries | VERIFIED |
| NEAR | VERIFIED |
| Column filters | VERIFIED |
| Ranking / bm25 / rank | VERIFIED |
| highlight / snippet | VERIFIED |
| matchinfo / offsets (FTS3/4) | PARTIALLY VERIFIED | Default + common format strings verified; some FTS4-only formats thinner |
| Contentless tables | VERIFIED |
| External content | PARTIALLY VERIFIED | Canonical delete/sync covered; backfill/projection edges thinner |
| Content tables | VERIFIED |
| Triggers + FTS | PARTIALLY VERIFIED | Maintenance sequences covered; advanced edges thinner |
| Special commands (optimize/rebuild/integrity-check) | VERIFIED |
| Prefix indexes | VERIFIED |
| Unicode / adversarial corpus | VERIFIED |
| Transactions / savepoints | VERIFIED |
| Error behavior | VERIFIED |
| FTS differential fuzz | VERIFIED |
| FTS stateful fuzz | VERIFIED |
| RTREE / dbstat / bytecode / tables_used | VERIFIED | dbstat synthetic pages; bytecode empty cursor |
| ANALYZE / REINDEX / VACUUM | VERIFIED | `:memory:` observable parity |
| EXPLAIN / INDEXED BY | PARTIALLY VERIFIED | Stub shapes / no-ops (missing INDEXED BY errors documented) |
| Prepared stmt schema invalidation | VERIFIED | Re-prepare after ALTER/DROP; `tests/contract/api/schema-invalidation.test.ts` |
| On-disk file format / C API | NOT APPLICABLE | |

## How to verify

```bash
bun run test:sqlite-compat   # requirements + gate + contract/fuzz/harness
bun run inventory            # oracle function/module inventory
bun run requirements         # refresh SQLite.org requirements + coverage
bun run build && bun run verify-package  # ESM browser build + isomorphic pack gates
```

Do not treat isolated unit tests of internal modules as proof of SQLite compatibility. The differential matrix runner is authoritative for SQL behavior; `test:sqlite-compat` is the release gate.

**Parity claim:** Verified against **SQLite 3.51.0** (`bun:sqlite`). Features marked **VERIFIED** are oracle-proven. **PARTIALLY VERIFIED** rows must not be marketed as complete. **NOT APPLICABLE** is the only allowed permanent omission from the SQL drop-in claim.

SQLite 3.54.0 adds `ieee754_from_int` and `ieee754_to_int`. Both are implemented
and differentially tested against Bun 1.4.0/macOS SQLite 3.54.0, including signed
bit patterns, infinities, NaN-to-NULL, exact storage-class requirements and arity
errors. The name inventory remains fail-closed for all core oracle functions.

The same SQLite 3.54.0 build enables `median`, `percentile`, `percentile_cont`
and `percentile_disc`. These aggregates now include oracle-checked interpolation,
discrete selection, NULL handling, grouped/window use, numeric storage-class
validation, fraction bounds/consistency and error messages. Older platform builds
without these optional extensions still run captured-result regression assertions.

## Reported parity regressions (#1035–#1079, #1085)

The reported parser, numeric/JSON/date functions, SELECT/window/recursive CTE, UPSERT,
constraint, DDL/catalog and pragma behaviors are covered by the `reported-*` contracts
and one seeded fixture for each of the 45 reports in `tests/corpus/reported/`.
Both SELECT and INSERT optimization paths are exercised. Snapshot clock reattachment
(`#1076`) and safe-integer numeric seeds (`#1077`) are portable API contracts, not native
SQLite features. SQLM v7 stores temporary-object membership and the new pragma settings;
images without these settings retain the byte-stable v6 layout. v5 and v6 remain readable.

This batch was verified with Bun 1.4.5 / SQLite **3.54.1**. REAL-to-text formatting follows
SQLite 3.53.2+ (17 significant digits with round-trip shortening); SQLite 3.51.0 used 15
significant digits, so this particular behavior is explicitly version-specific. No claim
is made that the current run replayed an older SQLite binary.

Every differential adapter preserves INTEGER/REAL identity before JavaScript decoding.
The native adapter uses `safeIntegers(true)` to distinguish INTEGER bigint from REAL number
and asks SQLite for `typeof()`/`quote()` of each typed cell; the memory adapter observes the
engine value before public wrapper removal. This includes prepared statements, duplicate
headers, PRAGMA rows and DML RETURNING, and does not reexecute writes. Only the existing FTS
rank epsilon permits a REAL quote difference. Error text retains constraint column names
and missing identifiers; the legacy A/B option names now both compare exact normalized text.

`ddl-introspection.test.ts` checks `sqlite_schema`, all table/index/foreign-key pragmas and
queries through every view after each seeded CREATE/ALTER/DROP operation. Expression grammar
includes hex/int64 boundaries, row values, variadic iif, printf, date formats/modifiers and
collation; the reported corpus also covers NULL window neighbours and recursive LIMIT.

The nightly and PR SQLLogicTest job downloads a pinned, checksum-verified upstream mirror
outside the repository. See `vendor/sqllogictest/README.md` for the exact revision and commands.
Unexpected failures fail the job. Expected failures require an exact file, line, diagnostic
and issue link in `compat/sqllogictest-skip.json`; changed diagnostics and unexpected successes
also fail. The register currently has no exclusions.


## Geopoly

The portable implementation follows SQLite's [Geopoly documentation](https://sqlite.org/geopoly.html)
and [version-3.53.2 source](https://github.com/sqlite/sqlite/blob/version-3.53.2/ext/rtree/geopoly.c).
The repository-pinned Bun 1.4.0 bundles SQLite 3.53.2 and exposes this extension without system
`libsqlite` linkage. Contracts cover all 13 functions, binary float32 encoding, point/polygon
predicates, transforms, aggregate bounds, virtual-table writes, rollback, and result storage classes.
The native polynomial sine approximation and malformed-input parse-status distinctions are preserved.
`geopoly_group_bbox` is an aggregate but cannot be used as a window function.

**Limits:** spatial queries use full scans; no physical R-Tree shadow layout is modeled.
`changes()` and `total_changes()` count logical rows without native shadow maintenance writes;
`last_insert_rowid()` retains the last logical INSERT. Direct shadow-table access, random rowid
allocation after INT64_MAX, and SQLM encoding of Geopoly tables throw explicit unsupported errors.
In-memory snapshot/fork and transaction rollback preserve polygons. These limits are pinned in
`geopoly-physical-storage`; they are emulator limitations, not native SQLite errors.
