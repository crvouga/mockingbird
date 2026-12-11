/** SQLite 3.53.2 Geopoly functions, implemented without native geometry code. */
import { SqliteError } from "../errors/index.ts";
import {
  asSqlReal,
  coerceToNumberPrefix,
  formatRealAsText,
  integerValueSql,
  isSqlReal,
  type SqlValue,
  utf8Decode,
} from "../types/value.ts";
import type { AggregateAccumulator, AggregateFactory } from "./aggregate.ts";
import {
  decodeGeopoly,
  encodeGeopoly,
  type GeopolyBounds,
  type GeopolyPolygon,
  geopolyArea,
  geopolyBounds,
  geopolyBoundsPolygon,
  geopolyContainsPoint,
  geopolyInputIsError,
  geopolyOverlap,
} from "./geopoly-geometry.ts";
import type { ScalarFunction } from "./registry.ts";

export {
  decodeGeopoly,
  encodeGeopoly,
  type GeopolyBounds,
  type GeopolyPolygon,
  geopolyBounds,
  geopolyInputIsError,
  geopolyOverlap,
} from "./geopoly-geometry.ts";

function requireArgs(name: string, args: SqlValue[], count: number): void {
  if (args.length !== count) throw new SqliteError(`wrong number of arguments to function ${name}()`, "other");
}

const coordinatePowers = new Map<number, bigint>();

/** SQLite sqlite3Fp2Convert10, with n=7 for %g's six significant digits.
 * The normalized multiplier is truncated, so native decimal ties sometimes
 * round differently from JavaScript toPrecision/toExponential.
 */
function coordinateDecimal(value: number): { digits: string; exponent: number } {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value);
  const bits = view.getUint32(0);
  let exponent = (bits >>> 23) & 255;
  let mantissa = BigInt(bits & 0x7fffff);
  if (exponent === 0) {
    const leading = 64 - mantissa.toString(2).length;
    mantissa <<= BigInt(leading);
    exponent = -149 - leading;
  } else {
    mantissa = (mantissa << 40n) | (1n << 63n);
    exponent -= 190;
  }
  const power = 6 - (((exponent + 63) * 78913) >> 18);
  let scale = coordinatePowers.get(power);
  if (scale === undefined) {
    const decimal = 10n ** BigInt(Math.abs(power));
    const width = decimal.toString(2).length;
    scale =
      power < 0
        ? (1n << BigInt(63 + width)) / decimal
        : width <= 64
          ? decimal << BigInt(64 - width)
          : decimal >> BigInt(width - 64);
    coordinatePowers.set(power, scale);
  }
  const high = (mantissa * scale) >> 64n;
  const decimal = high >> BigInt(-(exponent + ((power * 108853) >> 15) + 1));
  const digits = decimal.toString();
  const rounded = (BigInt(digits.slice(0, 6)) + (digits[6]! >= "5" ? 1n : 0n)).toString();
  return { digits: rounded.replace(/0+$/, ""), exponent: rounded.length - 1 - power + digits.length - 6 };
}

/** SQLite's %g (six significant digits), with %!g's mandatory decimal point. */
function coordinateText(value: number, alternate: boolean): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value < 0 ? "-Inf" : "Inf";
  if (value === 0) return alternate ? "0.0" : "0";
  const negative = value < 0;
  const { digits, exponent } = coordinateDecimal(Math.abs(value));
  let result: string;
  if (exponent < -4 || exponent >= 6) {
    result = digits[0]! + (digits.length > 1 ? `.${digits.slice(1)}` : alternate ? ".0" : "");
    result += `e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  } else {
    const point = exponent + 1;
    if (point <= 0) result = `0.${"0".repeat(-point)}${digits}`;
    else if (point >= digits.length) result = digits + "0".repeat(point - digits.length) + (alternate ? ".0" : "");
    else result = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  return (negative ? "-" : "") + result;
}

function sqlText(value: SqlValue): string {
  if (value instanceof Uint8Array) return utf8Decode(value);
  if (isSqlReal(value)) return formatRealAsText(value.value);
  if (typeof value === "number" && !Number.isInteger(value)) return formatRealAsText(value);
  return String(value);
}

function polygonJson(polygon: GeopolyPolygon): string {
  const pairs: string[] = [];
  for (let i = 0; i < polygon.length; i += 2)
    pairs.push(`[${coordinateText(polygon[i]!, true)},${coordinateText(polygon[i + 1]!, true)}]`);
  pairs.push(pairs[0]!);
  return `[${pairs.join(",")}]`;
}

/** The native extension deliberately uses this polynomial, rather than libm sin. */
function geopolySine(angle: number): number {
  if (angle >= 1.5 * Math.PI) angle -= 2 * Math.PI;
  if (angle >= 0.5 * Math.PI) return -geopolySine(angle - Math.PI);
  const square = angle * angle;
  const cube = square * angle;
  const fifth = cube * square;
  return 0.9996949 * angle - 0.16567 * cube + 0.0075134 * fifth;
}

class GeopolyGroupBounds implements AggregateAccumulator {
  private bounds: GeopolyBounds | undefined;
  step(args: SqlValue[]): void {
    requireArgs("geopoly_group_bbox", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    if (!polygon && geopolyInputIsError(args[0]!)) return;
    const next: GeopolyBounds = polygon ? geopolyBounds(polygon) : [0, 0, 0, 0];
    if (!this.bounds) this.bounds = next;
    else {
      if (next[0] < this.bounds[0]) this.bounds[0] = next[0];
      if (next[1] > this.bounds[1]) this.bounds[1] = next[1];
      if (next[2] < this.bounds[2]) this.bounds[2] = next[2];
      if (next[3] > this.bounds[3]) this.bounds[3] = next[3];
    }
  }
  finalize(): SqlValue {
    return this.bounds ? encodeGeopoly(geopolyBoundsPolygon(this.bounds)) : null;
  }
}

export const geopolyAggregateFunctions: Record<string, AggregateFactory> = {
  geopoly_group_bbox: () => new GeopolyGroupBounds(),
};

export const geopolyFunctions: Record<string, ScalarFunction> = {
  geopoly_blob(args) {
    requireArgs("geopoly_blob", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    return polygon ? encodeGeopoly(polygon) : null;
  },
  geopoly_json(args) {
    requireArgs("geopoly_json", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    return polygon ? polygonJson(polygon) : null;
  },
  geopoly_svg(args) {
    if (!args.length) return null;
    const polygon = decodeGeopoly(args[0]!);
    if (!polygon) return null;
    const pairs: string[] = [];
    for (let i = 0; i < polygon.length; i += 2)
      pairs.push(`${coordinateText(polygon[i]!, false)},${coordinateText(polygon[i + 1]!, false)}`);
    pairs.push(pairs[0]!);
    let result = `<polyline points='${pairs.join(" ")}'`;
    for (const attribute of args.slice(1)) {
      if (attribute === null) continue;
      const text = sqlText(attribute).split("\0", 1)[0]!;
      if (text) result += ` ${text}`;
    }
    return `${result}></polyline>`;
  },
  geopoly_area(args) {
    requireArgs("geopoly_area", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    if (!polygon) return null;
    const area = geopolyArea(polygon);
    return Number.isNaN(area) ? null : asSqlReal(area);
  },
  geopoly_bbox(args) {
    requireArgs("geopoly_bbox", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    return polygon ? encodeGeopoly(geopolyBoundsPolygon(geopolyBounds(polygon))) : null;
  },
  geopoly_ccw(args) {
    requireArgs("geopoly_ccw", args, 1);
    const polygon = decodeGeopoly(args[0]!);
    if (!polygon) return null;
    if (geopolyArea(polygon) < 0) {
      for (let left = 2, right = polygon.length - 2; left < right; left += 2, right -= 2) {
        const x = polygon[left]!;
        const y = polygon[left + 1]!;
        polygon[left] = polygon[right]!;
        polygon[left + 1] = polygon[right + 1]!;
        polygon[right] = x;
        polygon[right + 1] = y;
      }
    }
    return encodeGeopoly(polygon);
  },
  geopoly_regular(args) {
    requireArgs("geopoly_regular", args, 4);
    const x = coerceToNumberPrefix(args[0]!);
    const y = coerceToNumberPrefix(args[1]!);
    const radius = coerceToNumberPrefix(args[2]!);
    let count = Number(BigInt.asIntN(32, integerValueSql(args[3]!)));
    if (count < 3 || radius <= 0) return null;
    count = Math.min(count, 1000);
    const polygon = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const angle = (2 * Math.PI * i) / count;
      polygon[i * 2] = x - radius * geopolySine(angle - 0.5 * Math.PI);
      polygon[i * 2 + 1] = y + radius * geopolySine(angle);
    }
    return encodeGeopoly(polygon);
  },
  geopoly_xform(args) {
    requireArgs("geopoly_xform", args, 7);
    const polygon = decodeGeopoly(args[0]!);
    if (!polygon) return null;
    const [a, b, c, d, e, f] = args.slice(1).map(coerceToNumberPrefix) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < polygon.length; i += 2) {
      const x = polygon[i]!;
      const y = polygon[i + 1]!;
      polygon[i] = a * x + b * y + e;
      polygon[i + 1] = c * x + d * y + f;
    }
    return encodeGeopoly(polygon);
  },
  geopoly_contains_point(args) {
    requireArgs("geopoly_contains_point", args, 3);
    const polygon = decodeGeopoly(args[0]!);
    return polygon
      ? geopolyContainsPoint(polygon, coerceToNumberPrefix(args[1]!), coerceToNumberPrefix(args[2]!))
      : null;
  },
  geopoly_overlap(args) {
    requireArgs("geopoly_overlap", args, 2);
    const first = decodeGeopoly(args[0]!);
    const second = decodeGeopoly(args[1]!);
    return first && second ? geopolyOverlap(first, second) : null;
  },
  geopoly_within(args) {
    requireArgs("geopoly_within", args, 2);
    const first = decodeGeopoly(args[0]!);
    const second = decodeGeopoly(args[1]!);
    if (!first || !second) return null;
    const overlap = geopolyOverlap(first, second);
    return overlap === 2 ? 1 : overlap === 4 ? 2 : 0;
  },
  geopoly_debug(args) {
    requireArgs("geopoly_debug", args, 1);
    // The official non-GEOPOLY_ENABLE_DEBUG build has this same NULL-returning
    // function. There is no observable debug state in the production extension.
    return null;
  },
};
