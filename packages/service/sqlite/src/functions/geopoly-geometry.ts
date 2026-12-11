/** Portable port of SQLite 3.53.2 ext/rtree/geopoly.c (public domain).
 * https://github.com/sqlite/sqlite/blob/version-3.53.2/ext/rtree/geopoly.c
 */
import { isSqlJsonText, type SqlValue } from "../types/value.ts";

/** Interleaved float32 x,y coordinates, without the redundant closing vertex. */
export type GeopolyPolygon = Float32Array;
export type GeopolyBounds = [minX: number, maxX: number, minY: number, maxY: number];

interface DecodedPolygon {
  polygon: GeopolyPolygon | null;
  error: boolean;
}

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function decodeInput(value: SqlValue): DecodedPolygon {
  if (value instanceof Uint8Array) {
    if (value.length < 28) return { polygon: null, error: true };
    const count = (value[1]! << 16) + (value[2]! << 8) + value[3]!;
    // The native decoder reports SQLITE_OK even when a sufficiently large BLOB
    // fails the header check. Both the virtual table and group_bbox observe it.
    if ((value[0] !== 0 && value[0] !== 1) || count * 8 + 4 !== value.length) {
      return { polygon: null, error: false };
    }
    const polygon = new Float32Array(count * 2);
    const input = new DataView(value.buffer, value.byteOffset, value.byteLength);
    const output = new DataView(polygon.buffer);
    for (let i = 0; i < polygon.length; i++) {
      // Copy bits, retaining negative zero and even noncanonical NaN payloads.
      output.setUint32(i * 4, input.getUint32(i * 4 + 4, value[0] === 1), HOST_LITTLE_ENDIAN);
    }
    return { polygon, error: false };
  }
  if (isSqlJsonText(value)) value = value.value;
  if (typeof value !== "string") return { polygon: null, error: true };
  return parsePolygonText(value.split("\0", 1)[0]!);
}

function parsePolygonText(input: string): DecodedPolygon {
  let offset = 0;
  const at = (index: number): string => input[index] ?? "\0";
  const digit = (value: string): boolean => value >= "0" && value <= "9";
  const skipSpace = (): string => {
    while (offset < input.length && /[ \t\n\r]/.test(input[offset]!)) offset++;
    return at(offset);
  };
  const number = (): { accepted: boolean; value: number } => {
    skipSpace();
    let index = at(offset) === "-" ? 1 : 0;
    if (at(offset + index) === "0" && digit(at(offset + index + 1))) return { accepted: false, value: 0 };
    let decimal = false;
    let exponent = false;
    for (; ; index++) {
      const character = at(offset + index);
      if (digit(character)) continue;
      if (character === ".") {
        if (at(offset + index - 1) === "-" || decimal) return { accepted: false, value: 0 };
        decimal = true;
        continue;
      }
      if (character === "e" || character === "E") {
        if (at(offset + index - 1) < "0") return { accepted: false, value: 0 };
        // Native -1 is truthy, but leaves the cursor unchanged. The caller then
        // rejects the non-delimiter. No partially parsed coordinate is returned.
        if (exponent) return { accepted: true, value: 0 };
        decimal = exponent = true;
        let next = at(offset + index + 1);
        if (next === "+" || next === "-") next = at(offset + ++index + 1);
        if (!digit(next)) return { accepted: false, value: 0 };
        continue;
      }
      break;
    }
    if (at(offset + index - 1) < "0") return { accepted: false, value: 0 };
    const parsed = Number.parseFloat(input.slice(offset));
    offset += index;
    return { accepted: true, value: Math.fround(Number.isNaN(parsed) ? 0 : parsed) };
  };
  // This distinction is intentional: "bad" reports SQLITE_OK, but [] reports
  // SQLITE_ERROR. Scalar functions return NULL for both.
  if (skipSpace() !== "[") return { polygon: null, error: false };
  offset++;
  const coordinates: number[] = [];
  let vertices = 0;
  while (skipSpace() === "[") {
    offset++;
    let dimensions = 0;
    while (true) {
      const parsed = number();
      if (!parsed.accepted) break;
      if (dimensions < 2) coordinates[vertices * 2 + dimensions] = parsed.value;
      dimensions++;
      if (dimensions === 2) vertices++;
      const delimiter = skipSpace();
      offset++;
      if (delimiter === ",") continue;
      if (delimiter !== "]" || dimensions < 2) return { polygon: null, error: true };
      break;
    }
    if (skipSpace() !== ",") break;
    offset++;
  }
  if (skipSpace() !== "]" || vertices < 4) return { polygon: null, error: true };
  offset++;
  if (skipSpace() !== "\0") return { polygon: null, error: true };
  const end = vertices * 2 - 2;
  if (coordinates[0] !== coordinates[end] || coordinates[1] !== coordinates[end + 1]) {
    return { polygon: null, error: true };
  }
  return { polygon: new Float32Array(coordinates.slice(0, end)), error: false };
}

export function decodeGeopoly(value: SqlValue): GeopolyPolygon | null {
  return decodeInput(value).polygon;
}

/** Native parse status; a NULL decode does not always mean SQLITE_ERROR. */
export function geopolyInputIsError(value: SqlValue): boolean {
  return decodeInput(value).error;
}

export function encodeGeopoly(polygon: GeopolyPolygon): Uint8Array {
  const count = polygon.length / 2;
  const bytes = new Uint8Array(polygon.byteLength + 4);
  bytes[0] = 1;
  bytes[1] = (count >> 16) & 255;
  bytes[2] = (count >> 8) & 255;
  bytes[3] = count & 255;
  const input = new DataView(polygon.buffer, polygon.byteOffset, polygon.byteLength);
  const output = new DataView(bytes.buffer);
  for (let i = 0; i < polygon.length; i++)
    output.setUint32(i * 4 + 4, input.getUint32(i * 4, HOST_LITTLE_ENDIAN), true);
  return bytes;
}

export function geopolyBounds(polygon: GeopolyPolygon): GeopolyBounds {
  let minX = polygon[0]!;
  let maxX = minX;
  let minY = polygon[1]!;
  let maxY = minY;
  for (let i = 2; i < polygon.length; i += 2) {
    const x = polygon[i]!;
    const y = polygon[i + 1]!;
    if (x < minX) minX = x;
    else if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    else if (y > maxY) maxY = y;
  }
  return [minX, maxX, minY, maxY];
}

export function geopolyBoundsPolygon([minX, maxX, minY, maxY]: GeopolyBounds): GeopolyPolygon {
  return new Float32Array([minX, minY, maxX, minY, maxX, maxY, minX, maxY]);
}

export function geopolyArea(polygon: GeopolyPolygon): number {
  let area = 0;
  for (let i = 0; i < polygon.length; i += 2) {
    const next = (i + 2) % polygon.length;
    // GeoCoord subtraction, addition and multiplication happen in float32.
    const dx = Math.fround(polygon[i]! - polygon[next]!);
    const sy = Math.fround(polygon[i + 1]! + polygon[next + 1]!);
    area += Math.fround(dx * sy) * 0.5;
  }
  return area;
}

function pointBeneathLine(x: number, y: number, x1: number, y1: number, x2: number, y2: number): number {
  if (x === x1 && y === y1) return 2;
  if (x1 < x2) {
    if (x <= x1 || x > x2) return 0;
  } else if (x1 > x2) {
    if (x <= x2 || x > x1) return 0;
  } else {
    if (x !== x1 || (y < y1 && y < y2) || (y > y1 && y > y2)) return 0;
    return 2;
  }
  const lineY = y1 + ((y2 - y1) * (x - x1)) / (x2 - x1);
  return y === lineY ? 2 : y < lineY ? 1 : 0;
}

export function geopolyContainsPoint(polygon: GeopolyPolygon, x: number, y: number): 0 | 1 | 2 {
  let count = 0;
  for (let i = 0; i < polygon.length; i += 2) {
    const next = (i + 2) % polygon.length;
    const below = pointBeneathLine(x, y, polygon[i]!, polygon[i + 1]!, polygon[next]!, polygon[next + 1]!);
    if (below === 2) return 1;
    count += below;
  }
  return count & 1 ? 2 : 0;
}

interface Segment {
  slope: number;
  intercept: number;
  y: number;
  initialY: number;
  side: 1 | 2;
}
interface Event {
  x: number;
  remove: boolean;
  segment: Segment;
}

function addSegments(events: Event[], polygon: GeopolyPolygon, side: 1 | 2): void {
  for (let i = 0; i < polygon.length; i += 2) {
    const next = (i + 2) % polygon.length;
    let x0 = polygon[i]!;
    let y0 = polygon[i + 1]!;
    let x1 = polygon[next]!;
    let y1 = polygon[next + 1]!;
    if (x0 === x1) continue;
    if (x0 > x1) {
      [x0, x1] = [x1, x0];
      [y0, y1] = [y1, y0];
    }
    const slope = Math.fround(Math.fround(y1 - y0) / Math.fround(x1 - x0));
    const segment: Segment = { slope, intercept: y1 - x1 * slope, initialY: y0, y: y0, side };
    events.push({ x: x0, remove: false, segment }, { x: x1, remove: true, segment });
  }
}

/** The source's bottom-up merge order also determines equal-event ordering. */
function mergeSort<T>(items: T[], rightFirst: (left: T, right: T) => boolean): T[] {
  const merge = (left: T[], right: T[]): T[] => {
    const output: T[] = [];
    let i = 0;
    let j = 0;
    while (i < left.length && j < right.length) {
      output.push(rightFirst(left[i]!, right[j]!) ? right[j++]! : left[i++]!);
    }
    while (i < left.length) output.push(left[i++]!);
    while (j < right.length) output.push(right[j++]!);
    return output;
  };
  const runs: Array<T[] | undefined> = [];
  for (const item of items) {
    let run = [item];
    let i = 0;
    while (runs[i]) {
      run = merge(runs[i]!, run);
      runs[i++] = undefined;
    }
    runs[i] = run;
  }
  let sorted: T[] = [];
  for (const run of runs) if (run) sorted = merge(run, sorted);
  return sorted;
}

/** Exact native sweep-line classifications: disjoint/overlap/within/contains/equal. */
export function geopolyOverlap(first: GeopolyPolygon, second: GeopolyPolygon): 0 | 1 | 2 | 3 | 4 {
  const events: Event[] = [];
  addSegments(events, first, 1);
  addSegments(events, second, 2);
  const sorted = mergeSort(events, (left, right) => right.x <= left.x);
  let x = sorted[0]?.x === 0 ? -1 : 0;
  let active: Segment[] = [];
  let needSort = false;
  const overlap = [false, false, false, false];
  for (const event of sorted) {
    if (event.x !== x) {
      x = event.x;
      if (needSort) {
        active = mergeSort(active, (left, right) => {
          const difference = right.y - left.y;
          return (difference === 0 ? right.slope - left.slope : difference) < 0;
        });
        needSort = false;
      }
      let previous: Segment | undefined;
      let mask = 0;
      for (const segment of active) {
        if (previous && previous.y !== segment.y) overlap[mask] = true;
        mask ^= segment.side;
        previous = segment;
      }
      previous = undefined;
      for (const segment of active) {
        segment.y = segment.slope * x + segment.intercept;
        if (previous) {
          if (previous.y > segment.y && previous.side !== segment.side) return 1;
          if (previous.y !== segment.y) overlap[mask] = true;
        }
        mask ^= segment.side;
        previous = segment;
      }
    }
    if (event.remove) {
      const index = active.indexOf(event.segment);
      if (index >= 0) active.splice(index, 1);
    } else {
      event.segment.y = event.segment.initialY;
      active.unshift(event.segment);
      needSort = true;
    }
  }
  if (!overlap[3]) return 0;
  if (overlap[1] && !overlap[2]) return 3;
  if (!overlap[1] && overlap[2]) return 2;
  return !overlap[1] && !overlap[2] ? 4 : 1;
}
