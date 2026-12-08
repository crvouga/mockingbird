/**
 * Query text normalization for `pg_stat_statements` (#961). PostgreSQL's extension replaces every
 * constant of a statement's parse tree by a `$n` placeholder, numbered after the highest `$n`
 * parameter the text already has, and keeps the rest of the text as the client sent it (case,
 * whitespace and comments included). This module does the same on the token stream instead of the
 * parse tree, for the statements PostgreSQL normalizes:
 *
 * - literals (numbers, strings in every quoting, bit strings), `TRUE` / `FALSE` / `NULL` and the
 *   field of `extract(field FROM ...)`; a unary minus in front of a number belongs to the number;
 * - a list of two or more constants or parameters after `IN` or inside `ARRAY[...]` collapses to
 *   one placeholder followed by a comment marking the elided rest, `$1` plus a block comment holding
 *   `, ...` (PostgreSQL 18);
 * - the integer ordinals of a query's `ORDER BY` / `GROUP BY` stay as written, as they are not constants.
 *
 * Everything this does not recognise stays as written, so a normalized text is never wrong about
 * the structure of the statement, only more specific than PostgreSQL's. Not modelled: constants that
 * only the analyzer finds (the width of `varchar(5)` is kept, as PostgreSQL keeps it, but a few
 * rarely used forms such as `AT TIME ZONE 'x'` or `COLLATE` names differ).
 *
 * @module
 */

type Kind = "ws" | "word" | "qident" | "string" | "number" | "param" | "op" | "punct";

interface Tok {
  kind: Kind;
  text: string;
  start: number;
  end: number;
}

const OP_CHARS = new Set(["+", "-", "*", "/", "<", ">", "=", "~", "!", "@", "#", "%", "^", "&", "|", "`", "?", ":"]);
const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD_CONT = /[A-Za-z0-9_$\u0080-￿]/;
const NUMBER =
  /^(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|(?:\d(?:_?\d)*\.?(?:\d(?:_?\d)*)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/;

/** Split `sql` into tokens; whitespace and comments are `ws`. Unterminated quoting runs to the end. */
function scan(sql: string): Tok[] {
  const out: Tok[] = [];
  const n = sql.length;
  let i = 0;
  const push = (kind: Kind, start: number, end: number): void => {
    out.push({ kind, text: sql.slice(start, end), start, end });
    i = end;
  };
  const quoted = (from: number, quote: string, backslash: boolean): number => {
    let j = from + 1;
    while (j < n) {
      const c = sql[j]!;
      if (backslash && c === "\\") j += 2;
      else if (c === quote) {
        if (sql[j + 1] === quote) j += 2;
        else return j + 1;
      } else j++;
    }
    return n;
  };
  while (i < n) {
    const c = sql[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") {
      let j = i + 1;
      while (j < n && " \t\n\r\f\v".includes(sql[j]!)) j++;
      push("ws", i, j);
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      push("ws", i, end === -1 ? n : end);
    } else if (c === "/" && sql[i + 1] === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else j++;
      }
      push("ws", i, j);
    } else if (c === "'") {
      push("string", i, quoted(i, "'", false));
    } else if (c === '"') {
      push("qident", i, quoted(i, '"', false));
    } else if (c === "$") {
      const digits = /^\$\d+/.exec(sql.slice(i, i + 12));
      if (digits) push("param", i, i + digits[0].length);
      else {
        const tag = DOLLAR_TAG.exec(sql.slice(i, i + 80));
        const close = tag ? sql.indexOf(tag[0], i + tag[0].length) : -1;
        if (tag && close !== -1) push("string", i, close + tag[0].length);
        else if (tag) push("string", i, n);
        else push("op", i, i + 1);
      }
    } else if (/\d/.test(c) || (c === "." && /\d/.test(sql[i + 1] ?? ""))) {
      const m = NUMBER.exec(sql.slice(i, i + 80))!;
      push("number", i, i + m[0].length);
    } else if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < n && WORD_CONT.test(sql[j]!)) j++;
      const word = sql.slice(i, j).toLowerCase();
      if (sql[j] === "'" && (word === "e" || word === "b" || word === "x")) {
        push("string", i, quoted(j, "'", word === "e"));
      } else if (word === "u" && sql[j] === "&" && sql[j + 1] === "'") {
        push("string", i, quoted(j + 1, "'", false));
      } else push("word", i, j);
    } else if ("()[],;.".includes(c)) {
      push("punct", i, i + 1);
    } else if (OP_CHARS.has(c)) {
      let j = i + 1;
      while (
        j < n &&
        OP_CHARS.has(sql[j]!) &&
        !(sql[j] === "-" && sql[j + 1] === "-") &&
        !(sql[j] === "/" && sql[j + 1] === "*")
      ) {
        j++;
      }
      push("op", i, j);
    } else push("op", i, i + 1);
  }
  return out;
}

/** Words after which a `-` in front of a number is a sign, not a subtraction. */
const SIGN_CONTEXT = new Set([
  "select",
  "where",
  "and",
  "or",
  "not",
  "when",
  "then",
  "else",
  "in",
  "like",
  "ilike",
  "between",
  "by",
  "limit",
  "offset",
  "on",
  "having",
  "values",
  "set",
  "returning",
  "case",
  "distinct",
  "all",
  "any",
  "some",
  "is",
  "using",
  "to",
  "from",
  "as",
  "union",
  "intersect",
  "except",
  "exists",
  "array",
  "row",
  "over",
  "fetch",
  "first",
  "next",
  "interval",
  "default",
]);
/** Type names whose parenthesized numbers are a type modifier (`numeric(10,2)`), not constants. */
const TYPMOD_TYPES = new Set([
  "numeric",
  "decimal",
  "varchar",
  "varying",
  "char",
  "character",
  "bpchar",
  "bit",
  "varbit",
  "timestamp",
  "timestamptz",
  "time",
  "timetz",
  "interval",
  "float",
  "vector",
]);
/** Words that end an ORDER BY / GROUP BY list. */
const BY_END = new Set([
  "limit",
  "offset",
  "fetch",
  "having",
  "window",
  "union",
  "intersect",
  "except",
  "for",
  "returning",
  "order",
  "group",
]);
const BY_FOLLOW = new Set(["asc", "desc", "nulls", "using", ...BY_END]);

const significant = (tokens: Tok[]): Tok[] => tokens.filter((t) => t.kind !== "ws");

/**
 * The text of `sql` with its constants replaced by `$n`; `normalize` false returns it only trimmed
 * of the whitespace, comments and semicolon around the statement.
 */
export function normalizeQueryText(sql: string, normalize: boolean): string {
  const all = scan(sql);
  const sig = significant(all);
  // the statement runs from its first token to its last, minus a closing semicolon
  let first = 0;
  while (first < sig.length && sig[first]!.text === ";") first++;
  let last = sig.length;
  while (last > first && sig[last - 1]!.text === ";") last--;
  if (first >= last) return sql.trim();
  const body = sig.slice(first, last);
  // trailing whitespace goes, a trailing comment stays (it is part of the statement's text)
  const startAt = body[0]!.start;
  let endAt = body[body.length - 1]!.end;
  for (const t of all) {
    if (t.kind === "ws" && t.start >= endAt && t.text.trim() !== "" && !/;/.test(sql.slice(endAt, t.start))) {
      endAt = t.end;
    }
  }
  if (!normalize) return sql.slice(startAt, endAt);

  let maxParam = 0;
  for (const t of body) if (t.kind === "param") maxParam = Math.max(maxParam, Number(t.text.slice(1)));
  let next = maxParam + 1;

  // 1. mark the constants
  const isConst: boolean[] = body.map(() => false);
  const typmod: boolean[] = body.map(() => false); // the numbers of a type modifier
  const absorbed: boolean[] = body.map(() => false); // a `-` that belongs to the number after it
  const word = (k: number): string => (body[k]?.kind === "word" ? body[k]!.text.toLowerCase() : "");
  // paren contexts: true when the group is a query (SELECT / WITH / VALUES / TABLE), so its ORDER BY
  // and GROUP BY items can be ordinals
  const parens: boolean[] = [];
  let inBy = false;
  for (let k = 0; k < body.length; k++) {
    const t = body[k]!;
    const prev = body[k - 1];
    const prevWord = word(k - 1);
    if (t.text === "(") {
      if (TYPMOD_TYPES.has(prevWord)) {
        // `numeric(10, 2)`: the numbers up to the closing parenthesis are part of the type
        let close = k + 1;
        while (close < body.length && (body[close]!.kind === "number" || body[close]!.text === ",")) close++;
        if (body[close]?.text === ")" && close > k + 1) {
          for (let m = k + 1; m < close; m++) typmod[m] = true;
        }
      }
      const w = word(k + 1);
      parens.push(w === "select" || w === "with" || w === "values" || w === "table");
      inBy = false;
      continue;
    }
    if (t.text === ")") {
      parens.pop();
      inBy = false;
      continue;
    }
    const queryLevel = parens.length === 0 || parens[parens.length - 1]!;
    if (t.kind === "word") {
      const w = t.text.toLowerCase();
      if ((w === "order" || w === "group") && word(k + 1) === "by") inBy = queryLevel;
      else if (BY_END.has(w) && w !== "order" && w !== "group") inBy = false;
      if (w === "true" || w === "false" || w === "null") {
        // IS [NOT] NULL / TRUE / FALSE are tests, not constants; so is the NULL of IS NOT DISTINCT FROM NULL
        const afterIs = prevWord === "is" || (prevWord === "not" && word(k - 2) === "is");
        const distinctFrom = w === "null" && prevWord === "from" && word(k - 2) === "distinct";
        if (!afterIs && !distinctFrom) isConst[k] = true;
      } else if (prev?.text === "(" && word(k - 2) === "extract" && word(k + 1) === "from") {
        isConst[k] = true; // extract(field FROM ...): the field is a string constant
      }
      continue;
    }
    if (t.kind === "string") {
      isConst[k] = true;
      continue;
    }
    if (t.kind === "number") {
      if (typmod[k]) continue;
      // an ORDER BY / GROUP BY ordinal is a column position, not a constant
      const ordinal =
        inBy &&
        /^\d+$/.test(t.text) &&
        (prevWord === "by" || prev?.text === ",") &&
        (k + 1 >= body.length || body[k + 1]!.text === "," || body[k + 1]!.text === ")" || BY_FOLLOW.has(word(k + 1)));
      if (ordinal) continue;
      isConst[k] = true;
      // a sign directly in front of it, when it cannot be a subtraction
      if (prev?.kind === "op" && prev.text === "-") {
        const before = body[k - 2];
        const operandEnds =
          before !== undefined &&
          (before.kind === "string" ||
            before.kind === "number" ||
            before.kind === "param" ||
            before.kind === "qident" ||
            before.text === ")" ||
            before.text === "]" ||
            (before.kind === "word" && !SIGN_CONTEXT.has(before.text.toLowerCase())));
        if (!operandEnds) absorbed[k - 1] = true;
      }
    }
  }

  // 2. a list of two or more constants or parameters after IN, or inside ARRAY[...], is squashed
  /** the index of the constant or parameter an element starts with (past its sign), or -1 */
  const element = (from: number): number => {
    const k = absorbed[from] ? from + 1 : from;
    if (k >= body.length) return -1;
    return isConst[k] || body[k]!.kind === "param" ? k : -1;
  };
  const squashes = new Map<number, number>(); // first element -> the last element of its list
  const arrays: boolean[] = []; // the open brackets: true for an ARRAY constructor, including its nested rows
  for (let k = 0; k < body.length; k++) {
    const text = body[k]!.text;
    if (text === "]") arrays.pop();
    const isIn = text === "(" && word(k - 1) === "in";
    const isArray =
      text === "[" &&
      (word(k - 1) === "array" || (arrays[arrays.length - 1] === true && /^[[,]$/.test(body[k - 1]?.text ?? "")));
    if (text === "[") arrays.push(isArray);
    if (!isIn && !isArray) continue;
    const firstElement = element(k + 1);
    let current = firstElement;
    let count = 0;
    let closed = false;
    while (current !== -1) {
      count++;
      const sep = body[current + 1]?.text;
      if (sep === ",") {
        current = element(current + 2);
        continue;
      }
      closed = sep === (isIn ? ")" : "]");
      break;
    }
    if (count >= 2 && closed) squashes.set(firstElement, current);
  }

  // 3. rebuild the text
  let out = "";
  let cursor = startAt;
  for (let k = 0; k < body.length; k++) {
    if (absorbed[k] || (!isConst[k] && !squashes.has(k))) continue;
    const t = body[k]!;
    out += sql.slice(cursor, absorbed[k - 1] ? body[k - 1]!.start : t.start);
    const lastElement = squashes.get(k);
    if (lastElement !== undefined) {
      out += `${t.kind === "param" ? t.text : `$${next++}`} /*, ... */`;
      cursor = body[lastElement]!.end;
      k = lastElement;
    } else {
      out += `$${next++}`;
      cursor = t.end;
    }
  }
  out += sql.slice(cursor, endAt);
  return out;
}

/**
 * The key two statements share when they differ only in constants, comments and spacing: PostgreSQL
 * hashes the parse tree, which is what this approximates with the normalized token stream.
 */
export function queryFingerprintText(normalized: string): string {
  const parts: string[] = [];
  for (const t of scan(normalized)) {
    // the comment that marks a squashed list is part of the tree (one placeholder standing for many)
    if (t.kind === "ws") {
      if (t.text === "/*, ... */") parts.push(", ...");
      continue;
    }
    parts.push(t.kind === "word" ? t.text.toLowerCase() : t.text);
  }
  // `a IN (1)` is `a = 1`; `a IN (1, 2)` and `a = ANY (ARRAY[1, 2])` are one parse tree in PostgreSQL
  return parts
    .join(" ")
    .replace(/\bin \( (\$\d+) \)/g, "= $1")
    .replace(/= any \( array \[ ([^[\]]*) \] \)/g, "in ( $1 )")
    .replace(/<> all \( array \[ ([^[\]]*) \] \)/g, "not in ( $1 )");
}
