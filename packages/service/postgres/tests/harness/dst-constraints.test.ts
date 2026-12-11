import { expect, test } from "bun:test";
import { validateConstraints } from "../../scripts/check-dst-constraints.ts";
const valid = { constraint: "example-gap", issue: 123, reason: "reproduction tracked by issue" };
test("DST guard rejects untracked constraints", async () => {
  await expect(validateConstraints([{ constraint: "hidden-gap" }], async () => "open")).rejects.toThrow("issue number");
});
test("DST guard rejects closed issues", async () => {
  await expect(validateConstraints([valid], async () => "closed")).rejects.toThrow("closed issue #123");
});
test("DST guard permits only open tracked constraints", async () => {
  await validateConstraints([valid], async () => "open");
  await validateConstraints([], async () => {
    throw new Error("empty register needs no network");
  });
});
