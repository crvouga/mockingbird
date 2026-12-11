import { type ResultSet, resultValues } from "../../src/executor/result.ts";
import { getScalarFunctions } from "../../src/functions/scalar.ts";
import { storageClassOf } from "../../src/types/value.ts";
import type { QueryResult } from "./types.ts";

export type CellSignature = readonly [storageClass: string, quoted: string];

/** Observe engine values before the public JS API erases INTEGER versus whole REAL. */
export function memoryCellSignatures(result: ResultSet): CellSignature[][] {
  const quote = getScalarFunctions().quote!;
  return resultValues(result).map((row) => row.map((value) => [storageClassOf(value), String(quote([value], {}))]));
}

export function withCellSignatures(result: QueryResult, raw: ResultSet): QueryResult {
  result.cellSignatures = memoryCellSignatures(raw);
  return result;
}
