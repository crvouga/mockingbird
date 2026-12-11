# Fuzz DST report — stateful / mixed-stateful / robustness

The stateful generator compares every statement, its rows, SQLSTATE, command tag,
affected rows, transaction status and the logical state against PostgreSQL 18.
The adapter normalizes command tags to the first keyword, as both pg and PGlite do.
It reads the actual Statement result, never the database's previous DML changes counter.

## Former divergence constraints removed (#1083)

- Multi-row INSERT and UPDATE are generated; statements roll back atomically on errors.
- Failed statements are generated inside BEGIN. Subsequent queries compare 25P02;
  ROLLBACK TO and full rollback recover the transaction.
- ROLLBACK TO preserves its target, so the generator may roll back to it repeatedly.
- SQL PREPARE and EXECUTE participate in transactions; prepared plans survive rollback.
- DDL runs inside transactions and savepoints. The generator rolls back its schema model
  alongside the database, including columns, indexes, views and materialized views.
- Transaction and DDL results use the full result comparison.

`tests/fuzz/dst/constraints.json` is the machine-readable divergence constraint register.
It is empty. A future exclusion must name its GitHub issue and reason; the package
compatibility gate checks that the issue remains open. A closed or missing issue fails
closed, requiring the exclusion to be removed and the behavior exercised.

## Test-domain boundaries

PGMM restore checkpoints run outside open transactions because the custom snapshot API
explicitly rejects restore inside a transaction. This is an API precondition, not a SQL
parity exclusion. Cross-engine random/clock equality is not asserted: deterministic PRNG
and fixed-clock behavior has its own contracts. Scans order by primary key to make row
comparison deterministic, and float aggregates use the suite's documented epsilon.

Logical-state dumps resume after recovery from an aborted transaction; while aborted,
ordinary queries are compared for 25P02. The failing SQL and seed are retained and shrunk.

## Concurrency

`test:multisession` uses real embedded PostgreSQL 18.3 and 2–4 independent wire sessions.
It compares returned, blocked and SQLSTATE outcomes after each scheduled step, including
pending statements on other sessions, final rows, sequence values and notifications.
`test:isolation` separately runs eight clients and 2000 list-append transactions by default,
checks dependency cycles and aborted/intermediate reads, and prints a minimal cycle witness.
