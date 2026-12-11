import { pgError, unsupported } from "../errors/error.ts";
import type { EngineCtx } from "../expressions/context.ts";
import type { DatabaseState } from "../storage/database-state.ts";

export interface CollationDefinition {
  oid: number;
  schema: string;
  name: string;
  provider: string;
  locale: string;
  deterministic: boolean;
}

const builtins: Record<string, string> = {
  C: "C",
  POSIX: "C",
  "C.utf8": "C",
  "C.UTF-8": "C",
  ucs_basic: "C",
  en_US: "en-US",
  "en_US.utf8": "en-US",
  "en_US.UTF-8": "en-US",
  "und-x-icu": "und",
  "en-US-x-icu": "en-US",
  unicode: "und",
};

export function resolveCollation(state: DatabaseState, name: string | string[]): CollationDefinition {
  const parts = typeof name === "string" ? name.split(".") : name;
  const unqualified = typeof name === "string" ? name : parts.at(-1)!;
  if (unqualified === "default" || unqualified === "pg_catalog.default")
    return resolveCollation(state, state.defaultCollation);
  const builtin = builtins[unqualified] ?? (parts[0] === "pg_catalog" ? builtins[parts.slice(1).join(".")] : undefined);
  if (builtin !== undefined)
    return {
      oid: builtin === "C" ? 950 : 12340,
      schema: "pg_catalog",
      name: unqualified,
      provider: builtin === "C" ? "c" : "i",
      locale: builtin,
      deterministic: true,
    };
  const key = Array.isArray(name) ? name.join(".") : name;
  const explicit = state.collations.get(key);
  if (explicit) return explicit;
  if (parts.length === 1)
    for (const schema of state.effectiveSearchPath()) {
      const found = state.collations.get(`${schema}.${key}`);
      if (found) return found;
    }
  throw pgError("undefined_object", `collation "${key}" for encoding "UTF8" does not exist`, "42704");
}

const collators = new Map<string, Intl.Collator>();
function collator(def: CollationDefinition): Intl.Collator {
  const key = `${def.locale}:${def.deterministic}`;
  let value = collators.get(key);
  if (!value) {
    const level = /-ks-level([123])/.exec(def.locale)?.[1];
    const locale = def.locale
      .replace(/-ks-level[123]/, "")
      .replace(/-u$/, "")
      .replaceAll("_", "-")
      .replace(/\.utf-?8$/i, "");
    try {
      value = new Intl.Collator(locale === "und" ? "en" : locale, {
        sensitivity: level === "1" ? "base" : level === "2" ? "accent" : "variant",
        caseFirst: "lower",
      });
    } catch {
      throw pgError("invalid_parameter_value", `invalid locale name: "${def.locale}"`, "22023");
    }
    collators.set(key, value);
  }
  return value;
}

export function compareText(state: DatabaseState, a: string, b: string, name?: string | string[]): number {
  const def = resolveCollation(state, name ?? state.defaultCollation);
  const binary = () => (a < b ? -1 : a > b ? 1 : 0);
  if (def.locale === "C") return binary();
  const result = collator(def).compare(a, b);
  return result || (def.deterministic ? binary() : 0);
}

export function createCollation(
  ctx: EngineCtx,
  stmt: {
    name: string[];
    provider: string;
    locale: string;
    deterministic: boolean;
    ifNotExists: boolean;
  },
): void {
  const schema =
    stmt.name.length > 1
      ? stmt.name.at(-2)!
      : (ctx.state.effectiveSearchPath().find((s) => s !== "pg_catalog") ?? "public");
  if (!ctx.state.schemas.has(schema)) throw pgError("undefined_object", `schema "${schema}" does not exist`, "3F000");
  const name = stmt.name.at(-1)!;
  const key = `${schema}.${name}`;
  if (ctx.state.collations.has(key)) {
    if (stmt.ifNotExists) return;
    throw pgError("duplicate_object", `collation "${name}" already exists`, "42710");
  }
  if (!["icu", "libc", "builtin"].includes(stmt.provider)) throw unsupported(`collation provider ${stmt.provider}`);
  if (!stmt.deterministic && stmt.provider !== "icu") throw unsupported("nondeterministic collations require ICU");
  const locale = builtins[stmt.locale] ?? stmt.locale;
  const def = {
    oid: ctx.state.nextOid(),
    schema,
    name,
    provider: stmt.provider === "icu" ? "i" : stmt.provider === "libc" ? "c" : "b",
    locale,
    deterministic: stmt.deterministic,
  };
  if (locale !== "C") collator(def);
  ctx.state.collations.set(key, def);
}
