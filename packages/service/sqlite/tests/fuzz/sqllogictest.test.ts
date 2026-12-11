import { describe, test } from "bun:test";
import { listSltFiles, runSltFile, sltLabel } from "./slt-runner.ts";

describe("sqllogictest differential", () => {
  const files = listSltFiles();
  for (const file of files) {
    test(
      sltLabel(file),
      () => {
        runSltFile(file, sltLabel(file), process.env.SQLITE_MEM_SLT_MODE === "sample" ? 32 : Number.POSITIVE_INFINITY);
      },
      30 * 60_000,
    );
  }
});
