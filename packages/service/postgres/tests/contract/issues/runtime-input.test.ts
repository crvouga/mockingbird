import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { Prng } from "../../../src/runtime/prng.ts";
import { parity, queryErrorParity } from "../helpers.ts";

for (const seed of [1, 2 ** 32 + 1, Number.MAX_SAFE_INTEGER, -(2 ** 40)]) {
  test(`number seed preserves all safe integer bits: ${seed}`, () => {
    const numeric = new Prng(seed);
    const integer = new Prng(BigInt(seed));
    expect(Array.from({ length: 8 }, () => numeric.nextU64())).toEqual(
      Array.from({ length: 8 }, () => integer.nextU64()),
    );
  });
}
test("high seed bits affect random and UUID streams", () => {
  const a = new Database({ seed: 1 });
  const b = new Database({ seed: 2 ** 32 + 1 });
  expect(a.query("SELECT random(), gen_random_uuid()")).not.toEqual(b.query("SELECT random(), gen_random_uuid()"));
});

for (const literal of [String.raw`E'\x00'`, String.raw`E'\000'`, String.raw`U&'\0000'`]) {
  queryErrorParity(`text rejects zero byte ${literal}`, [], `SELECT ${literal}`);
}
queryErrorParity("convert_from rejects zero byte", [], "SELECT convert_from(decode('00', 'hex'), 'UTF8')");
queryErrorParity("convert_from rejects invalid UTF8", [], "SELECT convert_from(decode('ff', 'hex'), 'UTF8')");
parity("zero byte remains valid in bytea", [], "SELECT encode(decode('00', 'hex'), 'hex')");
for (const input of [
  "2024-01-15 12:30:00 America/New_York",
  "2024-07-15 12:30:00 America/New_York",
  "2024-01-15 12:30:00 Asia/Kolkata",
  "2024-11-03 01:30:00 America/New_York",
  "2024-03-10 02:30:00 America/New_York",
]) {
  parity(`timestamptz named zone ${input}`, [], `SELECT '${input}'::timestamptz::text AS value`);
}
