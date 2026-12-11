import { asSqlReal, coerceToNumber, type SqlValue } from "../types/value.ts";
import type { FunctionContext, ScalarFunction } from "./registry.ts";

const JULIAN_UNIX_EPOCH = 2440587.5;

/** Construct UTC dates without Date.UTC's special handling of years 0..99. */
function utcDate(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, millis = 0): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, millis);
  return date;
}

function validDate(date: Date): boolean {
  const julian = date.getTime() / 86400000 + JULIAN_UNIX_EPOCH;
  return julian >= 0 && julian < 5373484.5;
}

function parseDate(value: SqlValue | undefined, context: FunctionContext): Date | null {
  if (value === undefined || value === "now") return context.now?.() ?? new Date("2000-01-01T00:00:00.000Z");
  if (value === null || value instanceof Uint8Array) return null;
  const number = coerceToNumber(value);
  if (number !== null) {
    if (number < 0 || number >= 5373484.5) return null;
    return new Date(Math.round(number * 86400000) - JULIAN_UNIX_EPOCH * 86400000);
  }
  if (typeof value !== "string") return null;
  const timeOnly = /^\d\d:\d\d/.test(value);
  const source = timeOnly ? `2000-01-01 ${value}` : value;
  const match =
    /^(-?\d{4})-(\d{2})-(\d{2})(?:[ T]+(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:\d{2})?\s*$/i.exec(source);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const millis = Math.round(Number(match[7] ?? 0) * 1000);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59) return null;
  const date = utcDate(year, month - 1, day, hour, minute, second, millis);
  const zone = match[8];
  if (zone && zone.toUpperCase() !== "Z") {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(4, 6));
    if (hours > 14 || minutes > 59) return null;
    date.setTime(date.getTime() - (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60000);
  }
  return validDate(date) ? date : null;
}

function shiftMonths(date: Date, months: number): { date: Date; overflowDays: number } {
  const result = new Date(date);
  const target = utcDate(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
  const last = utcDate(target.getUTCFullYear(), target.getUTCMonth() + 1, 0).getUTCDate();
  result.setUTCFullYear(target.getUTCFullYear(), target.getUTCMonth(), date.getUTCDate());
  return { date: result, overflowDays: Math.max(0, date.getUTCDate() - last) };
}

function applyModifier(date: Date, modifier: string, flags: { subsec: boolean; overflowDays: number }): Date | null {
  const result = new Date(date);
  const normalized = modifier.trim().toLowerCase();
  if (normalized === "unixepoch") return new Date((date.getTime() / 86400000 + JULIAN_UNIX_EPOCH) * 1000);
  if (normalized === "utc" || normalized === "localtime") return result;
  if (normalized === "subsec" || normalized === "subsecond") {
    flags.subsec = true;
    return result;
  }
  if (normalized === "floor" || normalized === "ceiling") {
    if (normalized === "floor") result.setUTCDate(result.getUTCDate() - flags.overflowDays);
    flags.overflowDays = 0;
    return result;
  }
  flags.overflowDays = 0;
  const span = /^([+-])(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(\.\d+)?)?$/.exec(normalized);
  if (span) {
    const sign = span[1] === "-" ? -1 : 1;
    const shifted = shiftMonths(date, sign * (Number(span[2]) * 12 + Number(span[3])));
    flags.overflowDays = shifted.overflowDays;
    shifted.date.setTime(
      shifted.date.getTime() +
        sign *
          (Number(span[4]) * 86400000 +
            Number(span[5] ?? 0) * 3600000 +
            Number(span[6] ?? 0) * 60000 +
            Number(span[7] ?? 0) * 1000 +
            Number(span[8] ?? 0) * 1000),
    );
    return shifted.date;
  }
  const weekday = /^weekday\s+([0-6])$/.exec(normalized);
  if (weekday) {
    const target = Number(weekday[1]);
    result.setUTCDate(result.getUTCDate() + ((target - result.getUTCDay() + 7) % 7));
  } else if (normalized === "start of day") result.setUTCHours(0, 0, 0, 0);
  else if (normalized === "start of month") {
    result.setUTCDate(1);
    result.setUTCHours(0, 0, 0, 0);
  } else if (normalized === "start of year") {
    result.setUTCMonth(0, 1);
    result.setUTCHours(0, 0, 0, 0);
  } else {
    const match = /^([+-]?\d+(?:\.\d+)?)\s+(second|minute|hour|day|month|year)s?$/.exec(normalized);
    if (!match) return null;
    const amount = Number(match[1]);
    switch (match[2]) {
      case "second":
        result.setTime(result.getTime() + amount * 1000);
        break;
      case "minute":
        result.setTime(result.getTime() + amount * 60000);
        break;
      case "hour":
        result.setTime(result.getTime() + amount * 3600000);
        break;
      case "day":
        result.setTime(result.getTime() + amount * 86400000);
        break;
      case "month":
      case "year": {
        const whole = Math.trunc(amount);
        const shifted = shiftMonths(result, whole * (match[2] === "year" ? 12 : 1));
        flags.overflowDays = shifted.overflowDays;
        shifted.date.setTime(shifted.date.getTime() + (amount - whole) * (match[2] === "year" ? 365 : 30) * 86400000);
        return shifted.date;
      }
    }
  }
  return result;
}

function applyModifiers(date: Date, modifiers: SqlValue[]): { date: Date; subsec: boolean } | null {
  const flags = { subsec: false, overflowDays: 0 };
  let current = date;
  for (const modifier of modifiers) {
    if (typeof modifier !== "string") return null;
    const next = applyModifier(current, modifier, flags);
    if (!next) return null;
    current = next;
  }
  return validDate(current) ? { date: current, subsec: flags.subsec } : null;
}

/** Prefer direct unix→ms to avoid julian float round-trip (off-by-one on some integers). */
function fromUnixSeconds(seconds: number): Date | null {
  const date = new Date(Math.round(seconds * 1000));
  return Number.isNaN(date.getTime()) ? null : date;
}

function resolveDate(args: SqlValue[], context: FunctionContext): { date: Date; subsec: boolean } | null {
  let source = args[0];
  let modifiers = args.slice(1);
  if (source === undefined) source = "now";
  if (typeof source === "string" && /^(subsec|subsecond)$/i.test(source)) {
    modifiers = [source, ...modifiers];
    source = "now";
  }
  if (modifiers[0] === "unixepoch") {
    const seconds = coerceToNumber(source);
    if (seconds === null) return null;
    const date = fromUnixSeconds(seconds);
    if (!date) return null;
    return applyModifiers(date, modifiers.slice(1));
  }
  if (typeof modifiers[0] === "string" && modifiers[0].trim().toLowerCase() === "auto") {
    const number = coerceToNumber(source);
    if (number === null) {
      // Non-numeric timestring: SQLite ignores auto and parses the timestring.
      modifiers = modifiers.slice(1);
    } else if (number >= 0 && number < 5373484.5) {
      // Julian day number.
      source = number;
      modifiers = modifiers.slice(1);
    } else {
      const date = fromUnixSeconds(number);
      if (!date) return null;
      return applyModifiers(date, modifiers.slice(1));
    }
  }
  const date = parseDate(source, context);
  if (!date) return null;
  return applyModifiers(date, modifiers);
}

function pad(value: number, length = 2): string {
  return value < 0 ? `-${String(-value).padStart(length, "0")}` : String(value).padStart(length, "0");
}

function isoDate(date: Date): string {
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function isoTime(date: Date, subsec = false): string {
  const base = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  return subsec ? `${base}.${pad(date.getUTCMilliseconds(), 3)}` : base;
}

function dayOfYear(date: Date): number {
  return (
    Math.floor(
      (utcDate(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()).getTime() -
        utcDate(date.getUTCFullYear(), 0, 1).getTime()) /
        86400000,
    ) + 1
  );
}

function formatDate(date: Date, format: string, subsec: boolean): string | null {
  if (/%(?:[^%YmdHMSfjswWJUuVGgekIlpPFRDT]|$)/.test(format.replace(/%%/g, ""))) return null;
  return format.replace(/%./g, (code) => {
    switch (code) {
      case "%%":
        return "%";
      case "%F":
        return isoDate(date);
      case "%D":
        return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${pad(date.getUTCFullYear() % 100)}`;
      case "%T":
        return isoTime(date);
      case "%R":
        return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
      case "%e":
        return String(date.getUTCDate()).padStart(2, " ");
      case "%k":
        return String(date.getUTCHours()).padStart(2, " ");
      case "%I":
        return pad(date.getUTCHours() % 12 || 12);
      case "%l":
        return String(date.getUTCHours() % 12 || 12).padStart(2, " ");
      case "%p":
        return date.getUTCHours() >= 12 ? "PM" : "AM";
      case "%P":
        return date.getUTCHours() >= 12 ? "pm" : "am";
      case "%u":
        return String(date.getUTCDay() || 7);
      case "%U":
        return pad(Math.floor((dayOfYear(date) - 1 - date.getUTCDay() + 7) / 7));
      case "%V":
      case "%G":
      case "%g": {
        const thursday = new Date(date);
        thursday.setUTCDate(date.getUTCDate() + 3 - ((date.getUTCDay() + 6) % 7));
        if (code === "%V") return pad(Math.floor((dayOfYear(thursday) - 1) / 7) + 1);
        return code === "%G" ? pad(thursday.getUTCFullYear(), 4) : pad(thursday.getUTCFullYear() % 100);
      }
      case "%Y":
        return pad(date.getUTCFullYear(), 4);
      case "%m":
        return pad(date.getUTCMonth() + 1);
      case "%d":
        return pad(date.getUTCDate());
      case "%H":
        return pad(date.getUTCHours());
      case "%M":
        return pad(date.getUTCMinutes());
      case "%S":
        return pad(date.getUTCSeconds());
      case "%f":
        return `${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`;
      case "%j":
        return pad(dayOfYear(date), 3);
      case "%s":
        return subsec ? (date.getTime() / 1000).toFixed(3) : String(Math.floor(date.getTime() / 1000));
      case "%w":
        return String(date.getUTCDay());
      case "%W":
        return pad(Math.floor((dayOfYear(date) - 1 + 7 - ((date.getUTCDay() + 6) % 7)) / 7));
      case "%J":
        return String(date.getTime() / 86400000 + JULIAN_UNIX_EPOCH);
      default:
        return code;
    }
  });
}

export const dateTimeFunctions: Readonly<Record<string, ScalarFunction>> = {
  date(args, context) {
    const value = resolveDate(args, context);
    return value ? isoDate(value.date) : null;
  },
  time(args, context) {
    const value = resolveDate(args, context);
    return value ? isoTime(value.date, value.subsec) : null;
  },
  datetime(args, context) {
    const value = resolveDate(args, context);
    return value ? `${isoDate(value.date)} ${isoTime(value.date, value.subsec)}` : null;
  },
  julianday(args, context) {
    const value = resolveDate(args, context);
    return value ? asSqlReal(value.date.getTime() / 86400000 + JULIAN_UNIX_EPOCH) : null;
  },
  strftime(args, context) {
    if (typeof args[0] !== "string") return null;
    const value = resolveDate(args.slice(1), context);
    return value ? formatDate(value.date, args[0], value.subsec) : null;
  },
  current_date(args, context) {
    return dateTimeFunctions.date!(args.length === 0 ? ["now"] : args, context);
  },
  current_time(args, context) {
    return dateTimeFunctions.time!(args.length === 0 ? ["now"] : args, context);
  },
  current_timestamp(args, context) {
    return dateTimeFunctions.datetime!(args.length === 0 ? ["now"] : args, context);
  },
  unixepoch(args, context) {
    const value = resolveDate(args.length === 0 ? ["now"] : args, context);
    return value
      ? value.subsec
        ? asSqlReal(value.date.getTime() / 1000)
        : Math.floor(value.date.getTime() / 1000)
      : null;
  },
  timediff(args, context) {
    if (args.length !== 2) return null;
    const a = parseDate(args[0], context);
    const b = parseDate(args[1], context);
    if (!a || !b) return null;
    const direction = a.getTime() < b.getTime() ? -1 : 1;
    let months = (a.getUTCFullYear() - b.getUTCFullYear()) * 12 + a.getUTCMonth() - b.getUTCMonth();
    let anchor = shiftMonths(b, months).date;
    while (direction * (a.getTime() - anchor.getTime()) < 0) {
      months -= direction;
      anchor = shiftMonths(b, months).date;
    }
    let ms = Math.abs(a.getTime() - anchor.getTime());
    const years = Math.floor(Math.abs(months) / 12);
    const days = Math.floor(ms / 86400000);
    ms %= 86400000;
    const hours = Math.floor(ms / 3600000);
    ms %= 3600000;
    const minutes = Math.floor(ms / 60000);
    ms %= 60000;
    const seconds = Math.floor(ms / 1000);
    return `${direction < 0 ? "-" : "+"}${pad(years, 4)}-${pad(Math.abs(months) % 12)}-${pad(days)} ${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(ms % 1000, 3)}`;
  },
};
