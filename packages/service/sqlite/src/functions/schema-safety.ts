import { SqliteError } from "../errors/index.ts";

/** SQLITE_DIRECTONLY functions are rejected when schema SQL is compiled, even in dead branches. */
export function assertSchemaFunctionsSafe(node: unknown): void {
  if (node === null || typeof node !== "object" || node instanceof Uint8Array) return;
  const value = node as { type?: string; name?: string };
  if (value.type === "function" && value.name?.toLowerCase() === "geopoly_debug")
    throw new SqliteError("unsafe use of geopoly_debug()");
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(assertSchemaFunctionsSafe);
    else if (typeof child === "object") assertSchemaFunctionsSafe(child);
  }
}
