/**
 * SQLite 3.53 REAL → text formatting (`%!.17g`), ported from sqlite3FpDecode + etGENERIC.
 * https://github.com/sqlite/sqlite/blob/version-3.53.2/src/util.c
 */

const ZBUF_SIZE = 32;

interface FpDecode {
  iDP: number;
  n: number;
  z: string[];
  sign: "-" | "+";
  isSpecial: number;
}

const powersOfTen = new Map<number, bigint>();

/** High 64 bits of a normalized power of ten, using exact integer arithmetic. */
function powerOfTen(exponent: number): bigint {
  const cached = powersOfTen.get(exponent);
  if (cached !== undefined) return cached;
  const decimal = 10n ** BigInt(Math.abs(exponent));
  const bits = decimal.toString(2).length;
  const normalized =
    exponent < 0
      ? (1n << BigInt(63 + bits)) / decimal
      : bits <= 64
        ? decimal << BigInt(64 - bits)
        : decimal >> BigInt(bits - 64);
  powersOfTen.set(exponent, normalized);
  return normalized;
}

/** SQLite rounds to 18 decimal digits before its final 17-digit formatting pass. */
function binaryToDecimal(bits: bigint, significant: number): { value: bigint; exponent: number } {
  let exponent = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & 0xfffffffffffffn;
  if (exponent === 0) {
    const leading = 64 - mantissa.toString(2).length;
    mantissa <<= BigInt(leading);
    exponent = -1074 - leading;
  } else {
    mantissa = (mantissa << 11n) | (1n << 63n);
    exponent -= 1086;
  }
  const power = significant - 1 - (((exponent + 63) * 78913) >> 18);
  let high = (mantissa * powerOfTen(power)) >> 64n;
  if (significant === 18) {
    high >>= BigInt(-(exponent + ((power * 108853) >> 15) + 2));
    high = (high + ((high << 1n) & 2n)) >> 1n;
  } else {
    high >>= BigInt(-(exponent + ((power * 108853) >> 15) + 1));
  }
  return { value: high, exponent: -power };
}

/** Port of sqlite3FpDecode (sqlite3.c ~36884). */
function fpDecode(r: number, iRound: number, mxRound: number): FpDecode {
  const zBuf = new Array<string>(ZBUF_SIZE).fill("0");
  let sign: "-" | "+" = "+";
  let isSpecial = 0;

  if (r < 0) {
    sign = "-";
    r = -r;
  } else if (r === 0) {
    return { sign: "+", isSpecial: 0, iDP: 1, n: 1, z: ["0"] };
  }

  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, r, true);
  const bits = view.getBigUint64(0, true);
  const e = Number(bits >> 52n);
  if ((e & 0x7ff) === 0x7ff) {
    isSpecial = bits === 0x7ff0000000000000n ? 1 : 2;
    return { sign, isSpecial, iDP: 0, n: 0, z: [] };
  }

  const decimal = binaryToDecimal(bits, iRound <= 0 || iRound >= 18 ? 18 : iRound + 1);
  const exp = decimal.exponent;
  let v = decimal.value;

  let i = ZBUF_SIZE - 1;
  while (v > 0n) {
    zBuf[i--] = String(Number(v % 10n));
    v /= 10n;
  }

  let n = ZBUF_SIZE - 1 - i;
  let iDP = n + exp;

  let roundAt = iRound;
  if (roundAt <= 0) {
    roundAt = iDP - roundAt;
    if (roundAt === 0 && zBuf[i + 1]! >= "5") {
      roundAt = 1;
      zBuf[i--] = "0";
      n++;
      iDP++;
    }
  }

  if (roundAt > 0 && (roundAt < n || n > mxRound)) {
    const zStart = i + 1;
    if (roundAt > mxRound) roundAt = mxRound;
    // SQLite 3.53's %!.17g shortens tails of 9s or 0s only when the
    // shorter decimal converts back to the same binary floating-point value.
    if (roundAt === 17) {
      const digit = (index: number) => zBuf[zStart + index]!;
      if (digit(15) === "9" && digit(14) === "9") {
        let j = 14;
        while (j > 0 && digit(j - 1) === "9") j--;
        const prefix = j === 0 ? 1n : BigInt(zBuf.slice(zStart, zStart + j).join("")) + 1n;
        if (r === Number(`${prefix}e${exp + n - j}`)) roundAt = j + 1;
      } else if (iDP >= n || (digit(15) === "0" && digit(14) === "0" && digit(13) === "0")) {
        let j = 13;
        while (j > 1 && digit(j - 1) === "0") j--;
        const prefix = BigInt(zBuf.slice(zStart, zStart + j).join(""));
        if (r === Number(`${prefix}e${exp + n - j}`)) roundAt = j + 1;
      }
    }
    n = roundAt;
    if (zBuf[zStart + roundAt]! >= "5") {
      let j = roundAt - 1;
      while (true) {
        const ch = zBuf[zStart + j]!;
        if (ch < "9") {
          zBuf[zStart + j] = String.fromCharCode(ch.charCodeAt(0) + 1);
          break;
        }
        zBuf[zStart + j] = "0";
        if (j === 0) {
          zBuf[i--] = "1";
          n++;
          iDP++;
          break;
        }
        j--;
      }
    }
  }

  while (n > 0 && zBuf[i + n] === "0") n--;

  return { sign, isSpecial, iDP, n, z: zBuf.slice(i + 1, i + 1 + n) };
}

function appendDigits(parts: string[], s: FpDecode, j: number, count: number): number {
  for (let k = 0; k < count; k++) {
    parts.push(j < s.n ? s.z[j++]! : "0");
  }
  return j;
}

/** `%!.17g` for REAL→TEXT (etGENERIC + flag_altform2). */
export function formatRealAsTextSqlite(value: number): string {
  if (Object.is(value, -0)) return "0.0";
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return "NaN";
    return value > 0 ? "Inf" : "-Inf";
  }
  if (value === 0) return "0.0";

  const s = fpDecode(value, 17, 26);
  if (s.isSpecial === 2) return "NaN";
  if (s.isSpecial === 1) return s.sign === "-" ? "-Inf" : "Inf";

  let precision = 17;
  const exp = s.iDP - 1;
  precision--;

  let useExp: boolean;
  if (exp < -4 || exp > precision) {
    useExp = true;
  } else {
    precision -= exp;
    useExp = false;
  }

  const parts: string[] = [];
  if (s.sign === "-") parts.push("-");

  const e2 = useExp ? 0 : s.iDP - 1;
  let j = 0;
  if (e2 < 0) {
    parts.push("0");
  } else {
    for (let e = e2; e >= 0; e--) {
      parts.push(j < s.n ? s.z[j++]! : "0");
    }
  }

  parts.push(".");

  let e = e2 + 1;
  let prec = precision;
  while (e < 0 && prec > 0) {
    parts.push("0");
    prec--;
    e++;
  }
  j = appendDigits(parts, s, j, prec);

  let end = parts.length;
  while (end > 0 && parts[end - 1] === "0") end--;
  if (end > 0 && parts[end - 1] === ".") {
    parts.splice(end, 0, "0");
    end++;
  }

  let out = parts.slice(0, end).join("");

  if (useExp) {
    out += "e";
    if (exp < 0) {
      out += "-";
      let absExp = -exp;
      if (absExp >= 100) {
        out += String(Math.floor(absExp / 100));
        absExp %= 100;
      }
      out += String(Math.floor(absExp / 10));
      out += String(absExp % 10);
    } else {
      out += "+";
      let absExp = exp;
      if (absExp >= 100) {
        out += String(Math.floor(absExp / 100));
        absExp %= 100;
      }
      out += String(Math.floor(absExp / 10));
      out += String(absExp % 10);
    }
  }

  return out;
}
