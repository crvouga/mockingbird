/**
 * Parse SQLLogicTest records and run them differentially (mem vs bun:sqlite).
 *
 * Record forms:
 *   statement ok|error
 *   <sql>
 *
 *   query <type-string> [nosort|rowsort|valuesort]
 *   <sql>
 *   ----
 *   <expected rows...>
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import skip from "../../compat/sqllogictest-skip.json";
import type { ContractDb, QueryResult, SqlValue } from "../harness/types.ts";
import { deepCompareResults } from "../harness/normalize.ts";
import { compareOrReport, withDatabases } from "./helpers.ts";

export type SltRecord =
  | { kind: "statement"; expect: "ok" | "error"; sql: string; line: number }
  | {
      kind: "query";
      types: string;
      sort: "nosort" | "rowsort" | "valuesort";
      sql: string;
      expected: string[];
      line: number;
    };

export function parseSlt(source: string): SltRecord[] {
  const lines = source.split(/\r?\n/);
  const records: SltRecord[] = [];
  let i = 0;
  let skipNext = false;

  while (i < lines.length) {
    const line = lines[i]!.trim();
    if (line === "" || line.startsWith("#")) {
      i++;
      continue;
    }
    if (line.startsWith("skipif ") || line.startsWith("onlyif ")) {
      const [condition, engine] = line.split(/\s+/);
      skipNext ||= condition === "skipif" ? engine === "sqlite" : engine !== "sqlite";
      i++;
      continue;
    }
    if (line === "halt") break;

    if (line.startsWith("statement ")) {
      const expect = line.slice("statement ".length).trim() as "ok" | "error";
      const start = i + 1;
      i++;
      const sqlLines: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        sqlLines.push(lines[i]!);
        i++;
      }
      if (!skipNext) records.push({ kind: "statement", expect, sql: sqlLines.join("\n").trim(), line: start });
      skipNext = false;
      continue;
    }

    if (line.startsWith("query ")) {
      const parts = line.split(/\s+/);
      const types = parts[1] ?? "";
      const sort = (parts[2] as SltRecord extends { sort: infer S } ? S : never) ?? "nosort";
      const start = i + 1;
      i++;
      const sqlLines: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "----") {
        if (lines[i]!.trim() !== "") sqlLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length && lines[i]!.trim() === "----") i++;
      const expected: string[] = [];
      while (i < lines.length && lines[i]!.trim() !== "") {
        expected.push(lines[i]!.trimEnd());
        i++;
      }
      if (!skipNext)
        records.push({
          kind: "query",
          types,
          sort: sort === "rowsort" || sort === "valuesort" ? sort : "nosort",
          sql: sqlLines.join("\n").trim(),
          expected,
          line: start,
        });
      skipNext = false;
      continue;
    }

    i++;
  }

  return records;
}

function cellString(value: SqlValue): string {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "string") return value;
  return Buffer.from(value).toString("hex");
}

function formatResult(result: QueryResult, sort: SltRecord extends { sort: infer S } ? S : never): string[] {
  if (!result.ok) return [];
  const rows = (result.values ?? result.rows.map((row) => Object.values(row))).map((cells) =>
    cells.map(cellString).join(" "),
  );
  if (sort === "rowsort") return [...rows].sort();
  if (sort === "valuesort") {
    const values = rows.flatMap((row) => row.split(" "));
    return values.sort();
  }
  return rows;
}

export function runSltFile(path: string, label: string, queryLimit = Number.POSITIVE_INFINITY): void {
  const records = parseSlt(readFileSync(path, "utf8"));
  const registered = skip.records.filter((entry) => entry.file === label);
  for (const entry of registered) {
    if (!/^https:\/\/github.com\/crvouga\/mockingbird\/issues\/\d+$/.test(entry.issue))
      throw new Error(`SLT skip must link an issue: ${label}:${entry.line}`);
    if (!records.some((record) => record.line === entry.line))
      throw new Error(`Stale SLT skip: ${label}:${entry.line}`);
  }
  withDatabases((memory, sqlite) => {
    let queries = 0;
    for (const record of records) {
      if (queries >= queryLimit) break;
      const expectedFailure = registered.find((entry) => entry.line === record.line);
      if (expectedFailure) {
        const mem = record.kind === "query" ? memory.query(record.sql) : memory.exec(record.sql);
        const ora = record.kind === "query" ? sqlite.query(record.sql) : sqlite.exec(record.sql);
        const comparison = deepCompareResults(mem, ora, {
          ignoreWriteCounters: record.kind === "query",
          ignoreErrorPhase: true,
        });
        if (comparison.equal || comparison.reason !== expectedFailure.failure)
          throw new Error(
            `SLT registered failure changed: ${label}:${record.line}: ${comparison.reason ?? "now passes"}`,
          );
        if (record.kind === "query") queries++;
        continue;
      }
      if (record.kind === "statement") {
        const mem = memory.exec(record.sql);
        const ora = sqlite.exec(record.sql);
        if (record.expect === "ok") {
          if (!mem.ok || !ora.ok)
            throw new Error(
              `expected success at ${label}:${record.line}: ${record.sql}: ${mem.error?.message} / ${ora.error?.message}`,
            );
          compareOrReport(`slt:${label}:${record.line}`, record.sql, record, mem, ora);
        } else {
          compareOrReport(`slt-err:${label}:${record.line}`, record.sql, record, mem, ora);
          if (mem.ok || ora.ok) {
            throw new Error(`expected error at ${label}:${record.line}: ${record.sql}`);
          }
        }
        continue;
      }

      const mem = memory.query(record.sql);
      const ora = sqlite.query(record.sql);
      queries++;
      if (record.sort !== "nosort") {
        for (const result of [mem, ora]) sortResult(result, record.sort);
      }
      compareOrReport(`slt:${label}:${record.line}`, record.sql, record, mem, ora);

      const formatted = formatResult(mem, record.sort);
      if (formatted.join("\n") !== record.expected.join("\n")) {
        // Prefer differential vs oracle; expected block is advisory when both engines agree.
        const oraFmt = formatResult(ora, record.sort);
        if (oraFmt.join("\n") === record.expected.join("\n") && formatted.join("\n") !== oraFmt.join("\n")) {
          throw new Error(
            `SLT expected mismatch at ${label}:${record.line}\nexpected:\n${record.expected.join("\n")}\ngot:\n${formatted.join("\n")}`,
          );
        }
      }
    }
  });
}

export const SLT_SAMPLE = [
  "select1.test",
  "select2.test",
  "select3.test",
  "select4.test",
  "select5.test",
  "index/between/1/slt_good_0.test",
  "evidence/in1.test",
  "evidence/slt_lang_aggfunc.test",
  "random/aggregates/slt_good_0.test",
];

export function listSltFiles(
  dir = process.env.SQLITE_MEM_SLT_ROOT ?? join(import.meta.dir, "../../vendor/sqllogictest/test"),
): string[] {
  const files = readdirSync(dir, { recursive: true })
    .filter((name) => name.endsWith(".test"))
    .filter(
      (name) => !process.env.SQLITE_MEM_SLT_ROOT || /^(?:select[^/]*\.test|(?:index|evidence|random)\/)/.test(name),
    )
    .filter((name) => process.env.SQLITE_MEM_SLT_MODE !== "sample" || SLT_SAMPLE.includes(name))
    .map((name) => join(dir, name))
    .sort();
  if (files.length === 0) throw new Error(`SQLLogicTest corpus is empty: ${dir}`);
  if (process.env.SQLITE_MEM_SLT_MODE === "sample" && files.length !== SLT_SAMPLE.length)
    throw new Error("SQLLogicTest fixed sample is incomplete");
  const shard = process.env.SQLITE_MEM_SLT_SHARD;
  if (!shard) return files;
  const [index, count] = shard.split("/").map(Number);
  if (!Number.isInteger(index) || !Number.isInteger(count) || count! < 1 || index! < 0 || index! >= count!)
    throw new Error(`Invalid SQLLogicTest shard: ${shard}`);
  return files.filter((_, fileIndex) => fileIndex % count! === index);
}

export function sltLabel(path: string): string {
  return relative(process.env.SQLITE_MEM_SLT_ROOT ?? join(import.meta.dir, "../../vendor/sqllogictest/test"), path);
}

function sortResult(result: QueryResult, mode: "rowsort" | "valuesort"): void {
  if (!result.ok) return;
  const values = result.values ?? result.rows.map((row) => result.columns.map((name) => row[name] ?? null));
  const paired = values.map((row, index) => ({ row, cells: result.cellSignatures?.[index] ?? [] }));
  if (mode === "valuesort") {
    const cells = paired.flatMap(({ row, cells }) => row.map((value, i) => ({ value, cell: cells[i]! })));
    cells.sort((a, b) => JSON.stringify(a.cell).localeCompare(JSON.stringify(b.cell)));
    result.columns = ["value"];
    result.values = cells.map(({ value }) => [value]);
    result.cellSignatures = cells.map(({ cell }) => [cell]);
  } else {
    paired.sort((a, b) => JSON.stringify(a.cells).localeCompare(JSON.stringify(b.cells)));
    result.values = paired.map(({ row }) => row);
    result.cellSignatures = paired.map(({ cells }) => cells);
  }
}

/** Unused helper kept for type-checking ContractDb usage in docs. */
export function _unusedDb(_db: ContractDb): void {}
