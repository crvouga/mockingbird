import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database, Snapshot } from "../../src/index.ts";

// Captured from the previous encoder before bulk numeric writes and UTF-8 reuse.
// Pin the wire bytes, not just a round trip through two potentially matching bugs.
// Re-captured for SQLM v6, which adds the user_version header field (#959); the rest of the
// layout is byte-identical to v5.
test("optimized snapshot encoding preserves the existing binary format", () => {
  const db = new Database();
  db.exec(
    "CREATE TABLE wire_fixture(id INTEGER PRIMARY KEY, small INT, large BIGINT, real_value REAL, unique_text TEXT, repeated_text TEXT, payload BLOB)",
  );
  const insert = db.prepare("INSERT INTO wire_fixture VALUES (?, ?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 129; i++)
      insert.run(
        i,
        i % 11 === 0 ? null : i - 70,
        i % 7 === 0 ? null : BigInt(i) * 4294967297n,
        i % 5 === 0 ? null : i / 8,
        i % 13 === 0 ? null : `row ${i}: café 🐦`,
        `group ${i % 4}`,
        i % 3 === 0 ? null : new Uint8Array([i & 255, 0, 255]),
      );
  });

  const bytes = db.snapshot().encode();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "b9a74dd4dc8a7ce440d147d618ddef6bc7896e2d61c86ec375299dd974699aa6",
  );
  const recovered = Snapshot.decode(bytes).open();
  expect(
    recovered.query(
      "SELECT id, small, CAST(large AS TEXT) AS large, real_value, unique_text, repeated_text, payload FROM wire_fixture ORDER BY id",
    ),
  ).toEqual(
    db.query(
      "SELECT id, small, CAST(large AS TEXT) AS large, real_value, unique_text, repeated_text, payload FROM wire_fixture ORDER BY id",
    ),
  );
  recovered.close();
  db.close();
});
