import { expect, test } from "bun:test";
import { checkHistory, type Isolation, type MicroOperation, type TransactionHistory } from "./history-checker.ts";
const read = (key: number, observed: string[]): MicroOperation => ({
  kind: "read",
  key,
  observed,
  started: 10,
  finished: 11,
});
const append = (key: number, value: string, observed: string[]): MicroOperation => ({
  kind: "append",
  key,
  value,
  observed,
  started: 1,
  finished: 2,
});
const tx = (
  id: number,
  operations: MicroOperation[],
  committed = true,
  isolation: Isolation = "READ COMMITTED",
): TransactionHistory => ({ id, operations, committed, isolation });
const kinds = (history: TransactionHistory[], final: Array<[number, string[]]>) =>
  checkHistory(history, new Map(final)).map((a) => a.kind);

test("checker accepts serial list append and read-your-writes", () => {
  expect(
    kinds(
      [tx(1, [append(0, "a", ["a"]), read(0, ["a"])]), tx(2, [read(0, ["a"]), append(0, "b", ["a", "b"])])],
      [[0, ["a", "b"]]],
    ),
  ).toEqual([]);
});
test("checker catches aborted reads and dirty writes", () => {
  expect(kinds([tx(1, [append(0, "a", ["a"])], false), tx(2, [read(0, ["a"])])], [[0, []]])).toContain("G1a");
  expect(kinds([tx(1, [append(0, "a", ["a"])], false), tx(2, [append(0, "b", ["a", "b"])])], [[0, ["b"]]])).toContain(
    "G0",
  );
});
test("checker catches an intermediate transaction version", () => {
  expect(
    kinds([tx(1, [append(0, "a", ["a"]), append(0, "b", ["a", "b"])]), tx(2, [read(0, ["a"])])], [[0, ["a", "b"]]]),
  ).toContain("G1b");
});
test("checker catches circular write dependencies", () => {
  expect(
    kinds(
      [
        tx(1, [append(0, "a", ["a"]), append(1, "c", ["b", "c"])]),
        tx(2, [append(1, "b", ["b"]), append(0, "d", ["a", "d"])]),
      ],
      [
        [0, ["a", "d"]],
        [1, ["b", "c"]],
      ],
    ),
  ).toContain("G0");
});
test("checker catches circular information flow", () => {
  expect(
    kinds(
      [tx(1, [append(0, "a", ["a"]), read(1, ["b"])]), tx(2, [append(1, "b", ["b"]), read(0, ["a"])])],
      [
        [0, ["a"]],
        [1, ["b"]],
      ],
    ),
  ).toContain("G1c");
});
test("checker catches lost updates / returned values that disappear", () => {
  expect(kinds([tx(1, [append(0, "a", ["a"])])], [[0, []]])).toContain("lost-update/phantom-result");
});
test("snapshot isolation rejects a single anti-dependency cycle", () => {
  expect(
    kinds(
      [
        tx(1, [read(0, []), read(1, ["b"])], true, "REPEATABLE READ"),
        tx(2, [append(0, "a", ["a"]), append(1, "b", ["b"])], true, "REPEATABLE READ"),
      ],
      [
        [0, ["a"]],
        [1, ["b"]],
      ],
    ),
  ).toContain("G-single");
});
test("serializable forbids write skew; snapshot isolation permits it", () => {
  const history = [
    tx(1, [read(0, []), append(1, "a", ["a"])], true, "SERIALIZABLE"),
    tx(2, [read(1, []), append(0, "b", ["b"])], true, "SERIALIZABLE"),
  ];
  expect(
    kinds(history, [
      [0, ["b"]],
      [1, ["a"]],
    ]),
  ).toContain("G2");
  for (const item of history) item.isolation = "REPEATABLE READ";
  expect(
    kinds(history, [
      [0, ["b"]],
      [1, ["a"]],
    ]),
  ).not.toContain("G2");
});
