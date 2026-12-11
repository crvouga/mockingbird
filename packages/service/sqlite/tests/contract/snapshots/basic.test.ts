import { expect, test } from "bun:test";
import { Database, Snapshot, SqliteError } from "../../../src/index.ts";
import { InMemoryAdapter } from "../../adapters/in-memory.ts";
import { expectParity } from "../../harness/assert.ts";
import { matrixBoth } from "../../harness/matrix.ts";
import { expectStateParity } from "../../harness/state-dump.ts";
import { setupBoth } from "../helpers.ts";

matrixBoth("SQL behavior matches before snapshot", (memory, sqlite) => {
  setupBoth(memory, sqlite, ["CREATE TABLE t(id INTEGER,name TEXT)", "INSERT INTO t VALUES (1,'a'),(2,'b')"]);
  expectParity(memory.query("SELECT * FROM t ORDER BY id"), sqlite.query("SELECT * FROM t ORDER BY id"));
});

/**
 * Behavioral A/B: both engines run the same ops; memory snapshot/restore must stay
 * lockstep with the live oracle under identical post-restore SQL (SQLM ≠ serialize()).
 */
matrixBoth("post-restore DML stays in lockstep with oracle", (memory, sqlite) => {
  setupBoth(memory, sqlite, [
    "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT UNIQUE, n INT DEFAULT 0)",
    "CREATE INDEX t_n ON t(n)",
    "INSERT INTO t(name, n) VALUES ('a', 1),('b', 0)",
  ]);
  expectStateParity(memory, sqlite);

  const snap = memory.snapshot();
  memory.exec("INSERT INTO t(name, n) VALUES ('gone', 9)");
  memory.restore(snap);

  const ops = [
    "INSERT INTO t(name, n) VALUES ('c', 2)",
    "UPDATE t SET n = n + 1 WHERE name = 'b'",
    "DELETE FROM t WHERE name = 'a'",
  ];
  for (const sql of ops) {
    expectParity(memory.exec(sql), sqlite.exec(sql));
  }
  expectParity(
    memory.query("SELECT id, name, n FROM t ORDER BY id"),
    sqlite.query("SELECT id, name, n FROM t ORDER BY id"),
  );
  expectStateParity(memory, sqlite);
});

/**
 * Regression (#959): PRAGMA user_version lives in the SQLite file header, so the oracle's
 * serialize()/deserialize() round-trip keeps it. SQLM must carry it through encode/decode/open too.
 */
matrixBoth("PRAGMA user_version survives snapshot restore (oracle: serialize/deserialize)", (memory, sqlite) => {
  setupBoth(memory, sqlite, ["CREATE TABLE t(id INTEGER PRIMARY KEY)", "PRAGMA user_version = 42"]);
  memory.restore(memory.snapshot());
  sqlite.restore(sqlite.snapshot());
  expectParity(memory.query("PRAGMA user_version"), sqlite.query("PRAGMA user_version"));
  expect(memory.query("PRAGMA user_version")).toMatchObject({ ok: true, rows: [{ user_version: 42 }] });
});

matrixBoth("PRAGMA user_version int32 edges survive snapshot restore", (memory, sqlite) => {
  for (const sql of [
    "PRAGMA user_version = -5",
    "PRAGMA user_version = 2147483647",
    "PRAGMA user_version = -2147483648",
  ]) {
    memory.exec(sql);
    sqlite.exec(sql);
    memory.restore(memory.snapshot());
    sqlite.restore(sqlite.snapshot());
    expectParity(memory.query("PRAGMA user_version"), sqlite.query("PRAGMA user_version"));
  }
});

matrixBoth("PRAGMA user_version outside int32 reads back as 0 like the oracle", (memory, sqlite) => {
  for (const sql of [
    "PRAGMA user_version = 2147483648",
    "PRAGMA user_version = -2147483649",
    "PRAGMA user_version = 4294967296",
  ]) {
    memory.exec("PRAGMA user_version = 7");
    sqlite.exec("PRAGMA user_version = 7");
    memory.exec(sql);
    sqlite.exec(sql);
    expectParity(memory.query("PRAGMA user_version"), sqlite.query("PRAGMA user_version"));
    memory.restore(memory.snapshot());
    sqlite.restore(sqlite.snapshot());
    expectParity(memory.query("PRAGMA user_version"), sqlite.query("PRAGMA user_version"));
  }
});

test("Snapshot.decode(encode()).open() and snapshot.open() keep user_version", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id INTEGER)");
  db.exec("PRAGMA user_version = 42");
  const snap = db.snapshot();
  const decoded = Snapshot.decode(snap.encode()).open();
  const opened = snap.open();
  expect(decoded.query("PRAGMA user_version")).toEqual([{ user_version: 42 }]);
  expect(opened.query("PRAGMA user_version")).toEqual([{ user_version: 42 }]);
  // Re-encoding a restored database is byte-stable (user_version is part of the image).
  expect([...decoded.snapshot().encode()]).toEqual([...snap.encode()]);
  decoded.exec("PRAGMA user_version = 43");
  expect(opened.query("PRAGMA user_version")).toEqual([{ user_version: 42 }]);
  expect(db.query("PRAGMA user_version")).toEqual([{ user_version: 42 }]);
  db.close();
  decoded.close();
  opened.close();
});

test("decode still reads SQLM v5 blobs (no user_version field) as user_version 0", () => {
  const db = new Database({ seed: 1 });
  db.exec("CREATE TABLE t(id INTEGER)");
  const bytes = db.snapshot().encode();
  // v5 layout == v6 minus the i32 user_version that follows the foreign_keys byte and schema_version.
  const v5 = new Uint8Array(bytes.length - 4);
  v5.set(bytes.subarray(0, 4), 0);
  new DataView(v5.buffer).setUint32(4, 5, true);
  v5.set(bytes.subarray(8, 8 + 1 + 4), 8); // foreign_keys + schema_version
  v5.set(bytes.subarray(8 + 1 + 4 + 4), 8 + 1 + 4);
  expect(Snapshot.decode(v5).open().query("PRAGMA user_version")).toEqual([{ user_version: 0 }]);
  db.close();
});

test("memory snapshot restores into a new adapter", () => {
  const source = new InMemoryAdapter();
  const restored = new InMemoryAdapter();
  try {
    source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY,name TEXT)");
    source.exec("INSERT INTO t(name) VALUES ('a'),('b')");
    restored.restore(source.snapshot());
    expectParity(restored.query("SELECT * FROM t ORDER BY id"), source.query("SELECT * FROM t ORDER BY id"));
  } finally {
    source.close();
    restored.close();
  }
});

test("memory snapshot roundtrip discards later mutations", () => {
  const db = new InMemoryAdapter();
  try {
    db.exec("CREATE TABLE t(id INTEGER)");
    db.exec("INSERT INTO t VALUES (1),(2)");
    const bytes = db.snapshot();
    db.exec("INSERT INTO t VALUES (3)");
    db.restore(bytes);
    const result = db.query("SELECT id FROM t ORDER BY id");
    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    db.close();
  }
});

test("checkpoint queries and branches leave the live database untouched", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id INTEGER)");
  db.exec("INSERT INTO t VALUES (1)");
  const checkpoint = db.checkpoint();
  db.exec("INSERT INTO t VALUES (2)");
  expect(db.query("SELECT id FROM t ORDER BY id", [], { at: checkpoint })).toEqual([{ id: 1 }]);
  const branch = db.branch(checkpoint);
  branch.exec("INSERT INTO t VALUES (3)");
  expect(branch.query("SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 3 }]);
  expect(db.query("SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
});

test("snapshot preserves schema constraints and defaults", () => {
  const source = new InMemoryAdapter();
  const restored = new InMemoryAdapter();
  try {
    source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY,label TEXT NOT NULL DEFAULT 'x')");
    restored.restore(source.snapshot());
    expect(restored.exec("INSERT INTO t DEFAULT VALUES").ok).toBe(true);
    expect(restored.query("SELECT * FROM t").rows).toEqual([{ id: 1, label: "x" }]);
    expect(restored.exec("INSERT INTO t(label) VALUES (NULL)").error?.category).toBe("constraint_notnull");
  } finally {
    source.close();
    restored.close();
  }
});

test("snapshot clone stays in lockstep under identical ops", () => {
  const source = new InMemoryAdapter();
  const clone = new InMemoryAdapter();
  try {
    source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT UNIQUE, n INT DEFAULT 0)");
    source.exec("CREATE INDEX t_n ON t(n)");
    source.exec("CREATE VIEW v AS SELECT id, name FROM t WHERE n > 0");
    source.exec("INSERT INTO t(name, n) VALUES ('a', 1),('b', 0)");
    clone.restore(source.snapshot());

    const ops = [
      "INSERT INTO t(name, n) VALUES ('c', 2)",
      "UPDATE t SET n = n + 1 WHERE name = 'b'",
      "DELETE FROM t WHERE name = 'a'",
    ];
    for (const sql of ops) {
      expectParity(source.exec(sql), clone.exec(sql));
    }
    expectParity(
      source.query("SELECT id, name, n FROM t ORDER BY id"),
      clone.query("SELECT id, name, n FROM t ORDER BY id"),
    );
    expectParity(source.query("SELECT * FROM v ORDER BY id"), clone.query("SELECT * FROM v ORDER BY id"));
    expectParity(
      source.query("SELECT name FROM sqlite_master WHERE type IN ('index','view') ORDER BY name"),
      clone.query("SELECT name FROM sqlite_master WHERE type IN ('index','view') ORDER BY name"),
    );
  } finally {
    source.close();
    clone.close();
  }
});

test("snapshot preserves rowids across restore and further inserts", () => {
  const source = new InMemoryAdapter();
  const clone = new InMemoryAdapter();
  try {
    source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
    source.exec("INSERT INTO t(id, name) VALUES (10, 'x')");
    source.exec("INSERT INTO t(name) VALUES ('y')");
    clone.restore(source.snapshot());
    expectParity(source.query("SELECT id, name FROM t ORDER BY id"), clone.query("SELECT id, name FROM t ORDER BY id"));
    expectParity(source.exec("INSERT INTO t(name) VALUES ('z')"), clone.exec("INSERT INTO t(name) VALUES ('z')"));
    expectParity(source.query("SELECT id, name FROM t ORDER BY id"), clone.query("SELECT id, name FROM t ORDER BY id"));
  } finally {
    source.close();
    clone.close();
  }
});

test("decode rejects newer snapshot format version", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id INTEGER)");
  const snap = db.snapshot().encode();
  // SQLM + little-endian u32 version at offset 4
  const bumped = new Uint8Array(snap);
  const view = new DataView(bumped.buffer, bumped.byteOffset, bumped.byteLength);
  const current = view.getUint32(4, true);
  view.setUint32(4, Math.max(current, 7) + 1, true);
  try {
    Snapshot.decode(bumped);
    expect.unreachable("expected decode to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(SqliteError);
    expect((err as SqliteError).category).toBe("snapshot_version");
    expect((err as SqliteError).sqliteCode).toBe("SQLITE_FORMAT");
    expect((err as SqliteError).code).toBe("SQLITE_FORMAT");
  }
  db.close();
});

test("decode rejects corrupt magic with a distinct error", () => {
  const db = new Database();
  db.exec("CREATE TABLE t(id INTEGER)");
  const snap = db.snapshot().encode();
  const corrupt = new Uint8Array(snap);
  corrupt[0] = "X".charCodeAt(0);
  try {
    Snapshot.decode(corrupt);
    expect.unreachable("expected decode to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(SqliteError);
    expect((err as SqliteError).category).toBe("other");
    expect((err as SqliteError).message).toMatch(/magic/);
    expect((err as SqliteError).category).not.toBe("snapshot_version");
  }
  db.close();
});

test("current snapshot version round-trips", () => {
  const a = new Database({ seed: 7 });
  a.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
  a.prepare("INSERT INTO t(name) VALUES (?)").run("Ada");
  const snap = a.snapshot();
  const bytes = snap.encode();
  expect(String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)).toBe("SQLM");
  const version = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  expect(version).toBe(6);
  const b = snap.open();
  expect(b.query("SELECT name FROM t")).toEqual([{ name: "Ada" }]);
  a.close();
  b.close();
});

test("decode rejects legacy SQLM v4 blobs", () => {
  const legacy = new Uint8Array(8);
  legacy.set([0x53, 0x51, 0x4c, 0x4d]); // SQLM
  new DataView(legacy.buffer).setUint32(4, 4, true);
  try {
    Snapshot.decode(legacy);
    expect.unreachable("expected decode to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(SqliteError);
    expect((err as SqliteError).category).toBe("snapshot_version");
  }
});

test("SQLM v6 round-trips index stores and is byte-stable", () => {
  const a = new Database({ seed: 3 });
  a.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
  a.exec("INSERT INTO t(name) VALUES ('a'), ('b')");
  const snap = a.snapshot();
  const bytes = snap.encode();
  expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBe(6);
  const b = snap.open();
  expect([...b.snapshot().encode()]).toEqual([...bytes]);
  expect(() => b.exec("INSERT INTO t(name) VALUES ('a')")).toThrow(/UNIQUE/);
  a.close();
  b.close();
});

test("open isolates writes and preserves encode bytes", () => {
  const parent = new Database();
  parent.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
  parent.exec("INSERT INTO t(name) VALUES ('a')");
  const child = parent.snapshot().open();
  expect([...child.snapshot().encode()]).toEqual([...parent.snapshot().encode()]);
  child.exec("INSERT INTO t(name) VALUES ('b')");
  expect(parent.query("SELECT name FROM t ORDER BY id")).toEqual([{ name: "a" }]);
  expect(child.query("SELECT name FROM t ORDER BY id")).toEqual([{ name: "a" }, { name: "b" }]);
  parent.close();
  child.close();
});

test("decode hydrates independently and does not mutate input bytes", () => {
  const source = new Database();
  source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
  source.exec("INSERT INTO t(name) VALUES ('a')");
  const snap = source.snapshot();
  const original = Uint8Array.from(snap.encode());
  const opened = snap.open();
  expect([...snap.encode()]).toEqual([...original]);
  expect(opened.query("SELECT name FROM t")).toEqual([{ name: "a" }]);
  opened.exec("INSERT INTO t(name) VALUES ('b')");
  expect(source.query("SELECT name FROM t")).toEqual([{ name: "a" }]);
  source.close();
  opened.close();
});

test("Snapshot.open is copy-on-write isolated from the template", () => {
  const template = new Database();
  template.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
  template.exec("INSERT INTO t(name) VALUES ('a')");
  const seed = template.snapshot();
  const a = seed.open();
  const b = seed.open();
  a.exec("INSERT INTO t(name) VALUES ('b')");
  expect(b.query("SELECT name FROM t ORDER BY id")).toEqual([{ name: "a" }]);
  expect(template.query("SELECT name FROM t ORDER BY id")).toEqual([{ name: "a" }]);
  template.close();
  a.close();
  b.close();
});

test("decode reuses the same Uint8Array via WeakMap", () => {
  const source = new Database();
  source.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT)");
  source.exec("INSERT INTO t(name) VALUES ('a')");
  const bytes = source.snapshot().encode();
  const first = Snapshot.decode(bytes).open();
  first.exec("INSERT INTO t(name) VALUES ('b')");
  const second = Snapshot.decode(bytes).open();
  expect(second.query("SELECT name FROM t ORDER BY id")).toEqual([{ name: "a" }]);
  source.close();
  first.close();
  second.close();
});

test("snapshot rejects an open transaction", () => {
  const db = new Database();
  db.exec("BEGIN");
  expect(() => db.snapshot()).toThrow(SqliteError);
  db.exec("ROLLBACK");
  db.close();
});
