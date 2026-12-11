# SQLite SQLLogicTest corpus

The small committed `test/` sample runs with normal package tests. CI additionally imports
all upstream `select*.test`, `index/**`, `evidence/**` and `random/**` records outside the
checkout (622 files at the pinned revision). Source: SQLite's public-domain
[SQLLogicTest](https://www.sqlite.org/sqllogictest/doc/trunk/about.wiki), mirrored at
[gregrahn/sqllogictest](https://github.com/gregrahn/sqllogictest).

Pinned commit: `c93ac416f05635ff5cc490009add936d9753d01d`.
Archive SHA256: `0b02c1f4ab85a6c3fc69ace07bb05d24a2b256b99503f78700b2832fb1296b80`.
The official Fossil archive required browser verification when this pin was collected;
the importer uses the mirror, verifies bytes, and never executes upstream scripts.

```bash
export SQLITE_MEM_SLT_ROOT=/tmp/mockingbird-sqllogictest/test
bun run import:sqllogictest -- --full
SQLITE_MEM_SLT_MODE=sample bun run test:sqllogictest
SQLITE_MEM_SLT_MODE=full bun run test:sqllogictest
# Optional nightly shard (zero-based index/count):
SQLITE_MEM_SLT_MODE=full SQLITE_MEM_SLT_SHARD=0/8 bun run test:sqllogictest
```

PRs run the fixed nine files in `SLT_SAMPLE`, retaining their setup statements and first
32 queries each. Nightly runs every record in every selected file; it has no query limit.
SQLite `skipif`/`onlyif` directives and `halt` are respected. Sort directives reorder typed
cells before differential comparison. The oracle is authoritative over historical expected
blocks and hashes. Error/column/type/quote mismatches fail; expected failures must be exact
records linked to issues in `compat/sqllogictest-skip.json` (currently empty).
