import { currentUserName, sessionUserName } from "../storage/roles.ts";
import { registerPrivilegeFunctions } from "./privilege-fns.ts";
import { isPostgresError, pgError } from "../errors/error.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { findIndexByOid } from "../schema/index-catalog.ts";
import { quoteIdent } from "../sql/deparse.ts";
import { deparseIndex, deparseIndexColumn } from "../sql/deparse-index.ts";
import type { SequenceData } from "../storage/database-state.ts";
import { setConfiguration } from "../storage/guc-catalog.ts";
import { databaseCatalogContext } from "../runtime/database-context.ts";
import { castTo } from "../types/cast.ts";
import { parseRelationInput } from "../types/regnamespace.ts";
import {
  arrayElemType,
  enumTypeName,
  isArrayType,
  isEnumType,
  makeArray,
  tv,
  type TypeId,
  typeDisplayName,
} from "../types/value.ts";
import { assertSequenceWritable } from "../transactions/read-only.ts";
import { argBigInt, argFloat, argInt, argText, type ScalarFn, strict } from "./util.ts";
import { isWallClock } from "../runtime/clock.ts";
import {
  blockingSleep,
  checkStatementTimeout,
  statementTimeLeftMs,
  statementTimeoutError,
} from "../runtime/statement-timeout.ts";
import { type Interval, timestampAddInterval } from "../types/datetime.ts";

/** pg_sleep: block for `seconds` of wall time, cut short (57014) by statement_timeout. */
function sleepSeconds(ctx: EngineCtx, seconds: number): void {
  checkStatementTimeout(ctx.state);
  if (!(seconds > 0)) return;
  const ms = seconds * 1000;
  const left = statementTimeLeftMs(ctx.state);
  if (left !== null && ms >= left) {
    if (isWallClock(ctx.state.clock)) blockingSleep(left);
    throw statementTimeoutError();
  }
  if (isWallClock(ctx.state.clock)) blockingSleep(ms);
}

export const PG_VERSION_TEXT = "PostgreSQL 18.3 (postgres-mem) on TypeScript, in-memory engine";
export const PG_SERVER_VERSION = "18.3";
export const PG_SERVER_VERSION_NUM = "180003";

function findSequenceForCall(ctx: EngineCtx, name: string): SequenceData {
  const parts = parseQualifiedName(name);
  const seq = /^\d+$/.test(name)
    ? [...ctx.state.schemas.values()]
        .flatMap((schema) => [...schema.sequences.values()])
        .find((sequence) => sequence.oid === Number(name))
    : ctx.state.findSequence(parts);
  if (!seq) {
    throw pgError("undefined_table", `relation "${name}" does not exist`, "42P01");
  }
  return seq;
}

function parseQualifiedName(name: string): string[] {
  // supports schema.name and quoted parts
  const parts: string[] = [];
  let current = "";
  let inQuote = false;
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    if (inQuote) {
      if (c === '"') {
        if (name[i + 1] === '"') {
          current += '"';
          i++;
        } else inQuote = false;
      } else current += c;
    } else if (c === '"') {
      inQuote = true;
    } else if (c === ".") {
      parts.push(current);
      current = "";
    } else {
      current += c.toLowerCase();
    }
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

function sequenceSessionKey(seq: SequenceData): string {
  return `${seq.schema}\0${seq.name}`;
}

function markSessionCurrval(ctx: EngineCtx, seq: SequenceData, value: bigint): void {
  ctx.state.sequenceCurrval.set(sequenceSessionKey(seq), value);
}

function sessionCurrvalDefined(ctx: EngineCtx, seq: SequenceData): boolean {
  return ctx.state.sequenceCurrval.has(sequenceSessionKey(seq));
}

function readSessionCurrval(ctx: EngineCtx, seq: SequenceData): bigint {
  return ctx.state.sequenceCurrval.get(sequenceSessionKey(seq))!;
}

export function sequenceNextval(ctx: EngineCtx, seq: SequenceData): bigint {
  const value =
    databaseCatalogContext(ctx.state).nextSequenceValue?.(seq, () => sequenceNextvalImpl(ctx, seq)) ??
    sequenceNextvalImpl(ctx, seq);
  markSessionCurrval(ctx, seq, value);
  ctx.state.lastSequence = { schema: seq.schema, name: seq.name };
  return value;
}

function sequenceNextvalImpl(ctx: EngineCtx, seq: SequenceData): bigint {
  assertSequenceWritable(ctx.state, "nextval", seq.temp);
  seq = ctx.state.ensureWritableSequence(seq);
  let next: bigint;
  if (!seq.isCalled) {
    next = seq.lastValue;
  } else {
    next = seq.lastValue + seq.increment;
    if (seq.increment > 0n && next > seq.maxValue) {
      if (!seq.cycle) {
        throw pgError(
          "sequence_generator_limit_exceeded",
          `nextval: reached maximum value of sequence "${seq.name}" (${seq.maxValue})`,
          "2200H",
        );
      }
      next = seq.minValue;
    } else if (seq.increment < 0n && next < seq.minValue) {
      if (!seq.cycle) {
        throw pgError(
          "sequence_generator_limit_exceeded",
          `nextval: reached minimum value of sequence "${seq.name}" (${seq.minValue})`,
          "2200H",
        );
      }
      next = seq.maxValue;
    }
  }
  seq.lastValue = next;
  seq.isCalled = true;
  // Model PostgreSQL's 32-value WAL reservation for ordinary CACHE 1 sequences.
  // There is no physical WAL/checkpoint stream in the portable engine.
  const remaining = seq.increment > 0n ? (seq.maxValue - next) / seq.increment : (seq.minValue - next) / seq.increment;
  const reserve = remaining < 32n ? remaining : 32n;
  seq.logCount = seq.temp || seq.unlogged ? 0n : (seq.logCount ?? 0n) > 0n ? seq.logCount! - 1n : reserve;
  markSessionCurrval(ctx, seq, next);
  ctx.state.lastSequence = { schema: seq.schema, name: seq.name };
  return next;
}

export function getMiscFunctions(): Map<string, ScalarFn> {
  const m = new Map<string, ScalarFn>();

  // pg_get_indexdef(oid) and pg_get_indexdef(oid, column, pretty); there is no two-argument form
  m.set("pg_get_indexdef", (ctx, args) => {
    if (args.length !== 1 && args.length !== 3) {
      const types = args.map((arg) => typeDisplayName(arg.t)).join(", ");
      throw pgError("undefined_function", `function pg_get_indexdef(${types}) does not exist`, "42883");
    }
    if (args.some((arg) => arg.v === null)) return tv("text", null);
    const found = findIndexByOid(ctx.state, argInt(ctx, args[0]!));
    // an oid that is not an index, like one that does not exist, is NULL rather than an error
    if (!found) return tv("text", null);
    const column = args.length === 3 ? argInt(ctx, args[1]!) : 0;
    const pretty = args.length === 3 && castTo(ctx, args[2]!, "bool", { explicit: true }).v === true;
    if (column === 0) return tv("text", deparseIndex(ctx, found.index, pretty));
    return tv("text", deparseIndexColumn(ctx, found.index, column, pretty));
  });

  // regnamespacein with soft errors: a malformed or unknown name is NULL
  m.set(
    "to_regnamespace",
    strict("regnamespace", (ctx, args) => {
      try {
        return castTo(ctx, tv("unknown", argText(ctx, args[0]!)), "regnamespace", { explicit: true });
      } catch (error) {
        if (isPostgresError(error) && ["42602", "3F000", "22003"].includes(error.sqlState)) {
          return tv("regnamespace", null);
        }
        throw error;
      }
    }),
  );

  // regclassin with soft errors: a name that is malformed or names no relation is NULL
  m.set(
    "to_regclass",
    strict("regclass", (ctx, args) => {
      const text = argText(ctx, args[0]!);
      try {
        const parsed = parseRelationInput(text, "improper");
        if ("oid" in parsed) return tv("regclass", parsed.oid);
        return tv("regclass", ctx.findRelationOid(parsed.parts));
      } catch (error) {
        if (isPostgresError(error) && ["42602", "42P01"].includes(error.sqlState)) return tv("regclass", null);
        throw error;
      }
    }),
  );

  // regtypein / regprocin with soft errors: a name that names no type (no single function) is NULL
  m.set(
    "to_regtype",
    strict("regtype", (ctx, args) => {
      try {
        return tv("regtype", ctx.regtypeIn(argText(ctx, args[0]!)));
      } catch (error) {
        if (isPostgresError(error) && ["42704", "42601", "42602", "3F000"].includes(error.sqlState)) {
          return tv("regtype", null);
        }
        throw error;
      }
    }),
  );
  m.set(
    "to_regproc",
    strict("regproc", (ctx, args) => {
      try {
        return tv("regproc", ctx.regprocIn(argText(ctx, args[0]!)));
      } catch (error) {
        if (isPostgresError(error) && ["42883", "42725", "42602", "3F000"].includes(error.sqlState)) {
          return tv("regproc", null);
        }
        throw error;
      }
    }),
  );

  // statistics are never pending here: every read already sees the current counters
  m.set("pg_stat_force_next_flush", () => tv("void", ""));

  m.set("version", () => tv("text", PG_VERSION_TEXT));
  m.set("current_database", (ctx) => tv("name", databaseCatalogContext(ctx.state).name));
  m.set("current_catalog", (ctx) => tv("name", databaseCatalogContext(ctx.state).name));
  m.set("current_schema", (ctx) => {
    const path = ctx.state.effectiveSearchPath();
    const first = path.find((s) => ctx.state.schemas.has(s));
    return tv("name", first ?? null);
  });
  m.set("current_schemas", (ctx, args) => {
    const includeImplicit = args.length > 0 ? args[0]!.v === true : false;
    const path = ctx.state.effectiveSearchPath().filter((s) => ctx.state.schemas.has(s));
    const schemas = includeImplicit ? ["pg_catalog", ...path] : path;
    return tv("name[]", makeArray("name", schemas));
  });
  m.set("current_user", (ctx) => tv("name", currentUserName(ctx.state)));
  m.set("session_user", (ctx) => tv("name", sessionUserName(ctx.state)));
  m.set("current_role", (ctx) => tv("name", currentUserName(ctx.state)));
  m.set("user", (ctx) => tv("name", currentUserName(ctx.state)));
  m.set("pg_backend_pid", () => tv("int4", 1));
  // txid_current / pg_current_xact_id: session-fns.ts
  // void results are non-NULL datums that print as ''; pg_sleep is strict. The sleeps really wait
  // only on the wall clock ({ now: "system" }); with a fixed or injected clock they return at once.
  m.set("pg_sleep", (ctx, args) => {
    if (args[0]?.v === null || args[0] === undefined) return tv("void", null);
    sleepSeconds(ctx, argFloat(ctx, args[0]));
    return tv("void", "");
  });
  // pg_sleep_for / pg_sleep_until are SQL functions over pg_sleep in PostgreSQL: NULL in, NULL out
  m.set("pg_sleep_for", (ctx, args) => {
    if (args[0]?.v === null || args[0] === undefined) return tv("void", null);
    const step = castTo(ctx, args[0], "interval", { explicit: true }).v as Interval;
    const start = ctx.clockNow();
    sleepSeconds(ctx, Number(timestampAddInterval(start, step) - start) / 1e6);
    return tv("void", "");
  });
  m.set("pg_sleep_until", (ctx, args) => {
    if (args[0]?.v === null || args[0] === undefined) return tv("void", null);
    const until = castTo(ctx, args[0], "timestamptz", { explicit: true }).v as bigint;
    sleepSeconds(ctx, Number(until - ctx.clockNow()) / 1e6);
    return tv("void", "");
  });
  // like regtypeout, an enum is schema-qualified only when its schema is not the one its bare name resolves to
  const visibleTypeName = (ctx: EngineCtx, t: TypeId): string => {
    if (isArrayType(t)) return `${visibleTypeName(ctx, arrayElemType(t))}[]`;
    if (!isEnumType(t)) return typeDisplayName(t);
    const qualified = enumTypeName(t);
    const dot = qualified.indexOf(".");
    const [schema, name] = [qualified.slice(0, dot), qualified.slice(dot + 1)];
    return ctx.state.findEnum([name])?.schema === schema ? name : typeDisplayName(t);
  };
  m.set("pg_typeof", (ctx, args) => tv("regtype", visibleTypeName(ctx, args[0]!.t)));
  m.set(
    "pg_column_size",
    strict("int4", (ctx, args) => {
      const text = castTo(ctx, args[0]!, "text", { explicit: true }).v as string;
      return tv("int4", new TextEncoder().encode(text).length + 4);
    }),
  );
  m.set("gen_random_uuid", (ctx) => tv("uuid", ctx.state.prng.nextUuid4()));
  m.set("uuidv4", (ctx) => tv("uuid", ctx.state.prng.nextUuid4()));
  m.set(
    "uuid_extract_version",
    strict("int2", (ctx, args) => {
      const u = castTo(ctx, args[0]!, "uuid", { explicit: true }).v as string;
      return tv("int2", Number.parseInt(u[14]!, 16));
    }),
  );

  m.set("current_setting", (ctx, args) => {
    if (args[0]!.v === null) return tv("text", null);
    const name = argText(ctx, args[0]!).toLowerCase();
    const missingOk = args.length > 1 && args[1]!.v === true;
    const value = ctx.state.getSetting(name);
    if (value === undefined) {
      if (missingOk) return tv("text", null);
      throw pgError("undefined_object", `unrecognized configuration parameter "${name}"`, "42704");
    }
    return tv("text", value);
  });
  m.set("set_config", (ctx, args) => {
    if (args[0]!.v === null) {
      throw pgError("null_value_not_allowed", "NULL value not allowed for parameter name", "22004");
    }
    const name = argText(ctx, args[0]!).toLowerCase();
    // a NULL value resets the parameter, as RESET does
    const value = args[1]!.v === null ? null : argText(ctx, args[1]!);
    return tv("text", setConfiguration(ctx.state, name, value, args[2]?.v === true));
  });

  // --- sequences -------------------------------------------------------------
  m.set(
    "nextval",
    strict("int8", (ctx, args) => {
      const seq = findSequenceForCall(ctx, argText(ctx, args[0]!));
      return tv("int8", sequenceNextval(ctx, seq));
    }),
  );
  m.set(
    "currval",
    strict("int8", (ctx, args) => {
      const seq = findSequenceForCall(ctx, argText(ctx, args[0]!));
      if (!sessionCurrvalDefined(ctx, seq)) {
        throw pgError(
          "object_not_in_prerequisite_state",
          `currval of sequence "${seq.name}" is not yet defined in this session`,
          "55000",
        );
      }
      return tv("int8", readSessionCurrval(ctx, seq));
    }),
  );
  m.set("lastval", (ctx) => {
    const last = ctx.state.lastSequence;
    if (!last) {
      throw pgError("object_not_in_prerequisite_state", "lastval is not yet defined in this session", "55000");
    }
    const seq = ctx.state.findSequence([last.schema, last.name]);
    if (!seq || !sessionCurrvalDefined(ctx, seq)) {
      throw pgError("object_not_in_prerequisite_state", "lastval is not yet defined in this session", "55000");
    }
    return tv("int8", readSessionCurrval(ctx, seq));
  });
  m.set(
    "setval",
    strict("int8", (ctx, args) => {
      const found = findSequenceForCall(ctx, argText(ctx, args[0]!));
      assertSequenceWritable(ctx.state, "setval", found.temp);
      const seq = ctx.state.ensureWritableSequence(found);
      const value = argBigInt(ctx, args[1]!);
      const isCalled = args.length > 2 ? args[2]!.v === true : true;
      if (value < seq.minValue || value > seq.maxValue) {
        throw pgError(
          "numeric_value_out_of_range",
          `setval: value ${value} is out of bounds for sequence "${seq.name}" (${seq.minValue}..${seq.maxValue})`,
          "22003",
        );
      }
      seq.lastValue = value;
      seq.isCalled = isCalled;
      seq.logCount = 0n;
      if (isCalled) markSessionCurrval(ctx, seq, value);
      ctx.state.lastSequence = { schema: seq.schema, name: seq.name };
      return tv("int8", value);
    }),
  );
  m.set(
    "pg_get_serial_sequence",
    strict("text", (ctx, args) => {
      const tableName = argText(ctx, args[0]!);
      const column = argText(ctx, args[1]!);
      const table = ctx.state.findTable(parseQualifiedName(tableName));
      if (!table) throw pgError("undefined_table", `relation "${tableName}" does not exist`, "42P01");
      const col = table.columns.find((c) => c.name === column);
      if (!col)
        throw pgError("undefined_column", `column "${column}" of relation "${table.name}" does not exist`, "42703");
      const seq = [...(ctx.state.schemas.get(table.schema)?.sequences.values() ?? [])].find(
        (candidate) => candidate.ownedBy?.table === table.name && candidate.ownedBy.column === column,
      );
      return tv("text", seq ? [seq.schema, seq.name].map(quoteIdent).join(".") : null);
    }),
  );

  // pg_index.indpred / indexprs hold the deparsed text already (not a pg_node_tree): hand it back
  m.set("pg_get_expr", (_ctx, args) => {
    const expr = args[0];
    return tv("text", expr && (expr.t === "text" || expr.t === "unknown") ? (expr.v as string | null) : null);
  });
  m.set("pg_get_userbyid", () => tv("name", "postgres"));
  m.set("pg_table_is_visible", (_ctx, args) => tv("bool", args[0]!.v !== null));
  m.set("pg_function_is_visible", (_ctx, args) => tv("bool", args[0]!.v !== null));
  m.set("pg_type_is_visible", (_ctx, args) => tv("bool", args[0]!.v !== null));
  registerPrivilegeFunctions(m);
  m.set("pg_encoding_to_char", (_ctx, args) => tv("name", args[0]!.v === null ? null : "UTF8"));
  m.set("pg_postmaster_start_time", (ctx) => tv("timestamptz", ctx.txNow));
  m.set("pg_conf_load_time", (ctx) => tv("timestamptz", ctx.txNow));
  m.set("inet_client_addr", () => tv("text", null));
  m.set("inet_server_addr", () => tv("text", null));
  m.set(
    "pg_size_pretty",
    strict("text", (ctx, args) => {
      let size = Number(argBigInt(ctx, args[0]!));
      const units = ["bytes", "kB", "MB", "GB", "TB", "PB"];
      let u = 0;
      while (Math.abs(size) >= 10240 && u < units.length - 1) {
        size /= 1024;
        u++;
      }
      return tv("text", `${Math.round(size)} ${units[u]}`);
    }),
  );
  m.set("pg_database_size", () => tv("int8", 8192n));

  // advisory locks: advisory-fns.ts

  m.set("pg_notification_queue_usage", () => tv("float8", 0));
  m.set("pg_listening_channels_check", () => tv("bool", true));
  m.set("pg_is_in_recovery", () => tv("bool", false));

  return m;
}
