import { expect } from "bun:test";
import { expectParity } from "../../harness/assert.ts";
import { matrixBoth } from "../../harness/matrix.ts";
import type { SqlValue } from "../../harness/types.ts";
import { errorParity, execParity, parity, queryErrorParity } from "../helpers.ts";

// Public SQLite Geopoly documentation plus version-3.53.2/ext/rtree/geopoly.c.
// Native SQLite, including its float32 rounding and exact BLOB bytes, is the oracle.
const square = "[[0,0],[4,0],[4,4],[0,4],[0,0]]";
const clockwise = "[[0,0],[0,4],[4,4],[4,0],[0,0]]";
const shapes = [
  square,
  clockwise,
  "[[1,1],[2,1],[2,2],[1,2],[1,1]]",
  "[[2,2],[6,2],[6,6],[2,6],[2,2]]",
  "[[4,0],[8,0],[8,4],[4,4],[4,0]]",
  "[[4,4],[8,4],[8,8],[4,8],[4,4]]",
  "[[10,10],[11,10],[11,11],[10,11],[10,10]]",
  "[[0,0],[4,0],[4,1],[1,1],[1,4],[0,4],[0,0]]",
  "[[0,0],[4,4],[4,0],[0,4],[0,0]]",
  "[[0,0],[1,0],[2,0],[0,0]]",
  "[[0,0],[0,1],[0,2],[0,0]]",
  "[[4,0],[4,4],[0,4],[0,0],[4,0]]",
];

for (const [index, polygon] of shapes.entries()) {
  parity(
    `Geopoly encodings area bounds winding ${index}`,
    [],
    "SELECT geopoly_json(?1) AS j, hex(geopoly_blob(?1)) AS b, geopoly_area(?1) AS a, typeof(geopoly_area(?1)) AS t, geopoly_json(geopoly_bbox(?1)) AS bb, hex(geopoly_ccw(?1)) AS ccw, geopoly_svg(?1,'class=\"shape\"',NULL,'',42) AS svg",
    [polygon],
  );
}
for (let first = 0; first < shapes.length; first++) {
  for (let second = first; second < shapes.length; second++) {
    parity(
      `Geopoly overlap/within pair ${first},${second}`,
      [],
      "SELECT geopoly_overlap(?1,?2) AS ab, geopoly_overlap(?2,?1) AS ba, geopoly_within(?1,?2) AS aw, geopoly_within(?2,?1) AS bw",
      [shapes[first]!, shapes[second]!],
    );
  }
}

for (const [index, polygon] of [square, clockwise, shapes[7]!, shapes[8]!].entries()) {
  matrixBoth(`Geopoly contains_point grid ${index}`, (memory, oracle) => {
    for (let x = -1; x <= 5; x += 0.5) {
      for (let y = -1; y <= 5; y += 0.5) {
        const sql = "SELECT geopoly_contains_point(?1,?2,?3) AS v";
        expectParity(memory.query(sql, [polygon, x, y]), oracle.query(sql, [polygon, x, y]), {
          ignoreWriteCounters: true,
        });
      }
    }
  });
}

const invalid: SqlValue[] = [
  null,
  0,
  1.5,
  "",
  "bad",
  "{}",
  "[]",
  "[[]]",
  "[[0,0],[1,0],[0,0]]",
  "[[0,0],[1,0],[0,1],[2,2]]",
  "[[0,0],[1,0],[0,1],[0,0]] trailing",
  "[[0,0],[1,0],[0,1],[0,null]]",
  new Uint8Array(4),
  new Uint8Array(27),
  new Uint8Array(28),
  new Uint8Array(36).fill(255),
];
for (const [index, value] of invalid.entries()) {
  parity(
    `Geopoly invalid input and aggregate parse status ${index}`,
    [],
    "SELECT geopoly_blob(?1) AS b, geopoly_json(?1) AS j, geopoly_area(?1) AS a, geopoly_bbox(?1) AS bb, geopoly_ccw(?1) AS ccw, geopoly_svg(?1) AS svg, geopoly_overlap(?1,?2) AS o, geopoly_within(?2,?1) AS w, geopoly_contains_point(?1,0,0) AS p, geopoly_json(geopoly_group_bbox(?1)) AS g",
    [value, square],
  );
}

for (const polygon of [
  "[[0,0],[1,0],[0,1],[0,0],]",
  "[[0,0,7],[1,0,8],[0,1,9],[0,0,10]]",
  " [[.5,0],[1,0],[0,1],[.5,0]] \r\n",
  "[[-.5,0],[1,0],[0,1],[-.5,0]]",
  "[[00,0],[1,0],[0,1],[00,0]]",
  "[[0,0],[1.,0],[0,1],[0,0]]",
  "[[0,0],[1e+2,0],[0,1],[0,0]]",
  "[[0,0],[1e999,0],[0,1],[0,0]]",
  "[[-0,-0],[1,0],[0,1],[-0,-0]]",
  "[[16777216,0],[16777220,0],[0,1],[16777217,0]]",
  square + "\0ignored",
]) {
  parity(
    `Geopoly native text grammar: ${JSON.stringify(polygon)}`,
    [],
    "SELECT geopoly_json(?1) AS j, hex(geopoly_blob(?1)) AS b",
    [polygon],
  );
}

for (const count of [0, 2, 3, 4, 5, 7, 12, 99, 1000, 1001, 4294967299]) {
  parity(
    `Geopoly regular approximate sine and side count ${count}`,
    [],
    "SELECT hex(geopoly_regular(0.125,-1.75,2.5,?1)) AS b, geopoly_area(geopoly_regular(0.125,-1.75,2.5,?1)) AS a, geopoly_json(geopoly_regular(0,0,1,?1)) AS j",
    [count],
  );
}
for (const radius of [0, -1, null, "bad", "2.5abc", 1e-30, 1e30]) {
  parity(
    `Geopoly regular numeric conversion radius ${radius}`,
    [],
    "SELECT hex(geopoly_regular(NULL,'2abc',?1,'4abc')) AS b",
    [radius],
  );
}

for (const [index, transform] of [
  [1, 0, 0, 1, 0, 0],
  [1, 0, 0, 1, 5, -3],
  [-1, 0, 0, 1, 0, 0],
  [0, 1, -1, 0, 0, 0],
  [1.125, 0.375, -0.25, 0.75, 0.123456789, -0.987654321],
  [1e30, 0, 0, 1e-30, 0, 0],
  [null, 0, 0, 1, 0, 0],
].entries()) {
  parity(
    `Geopoly affine transform float32 ${index}`,
    [],
    "SELECT hex(geopoly_xform(?1,?2,?3,?4,?5,?6,?7)) AS b, geopoly_json(geopoly_xform(?1,?2,?3,?4,?5,?6,?7)) AS j, geopoly_area(geopoly_xform(?1,?2,?3,?4,?5,?6,?7)) AS a",
    [square, ...transform],
  );
}
parity(
  "Geopoly transforms expose native nonfinite coordinate rendering",
  [],
  "SELECT geopoly_json(geopoly_xform(?1,1e999,0,0,1,0,0)) AS j, geopoly_area(geopoly_xform(?1,1e999,0,0,1,0,0)) AS a",
  [square],
);

// Build the vendor wire format independently, including big endian and signed zero.
function polygonBlob(coordinates: number[], littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(4 + coordinates.length * 4);
  bytes[0] = Number(littleEndian);
  const count = coordinates.length / 2;
  bytes[1] = (count >> 16) & 255;
  bytes[2] = (count >> 8) & 255;
  bytes[3] = count & 255;
  const view = new DataView(bytes.buffer);
  for (const [index, value] of coordinates.entries()) view.setFloat32(4 + index * 4, value, littleEndian);
  return bytes;
}
for (const littleEndian of [false, true]) {
  for (const [index, coordinates] of [
    [-0, -0, 4, 0, 4, 4, 0, 4],
    [0.000001234567, -1.234567, 1000000, 0, 0, 1.234375],
    [16777216.25, 0, 16777220.5, 0, 16777220.5, 1, 16777216.25, 1],
    [1e-40, 1e-30, 1e30, 0, 0, 1e20],
  ].entries()) {
    parity(
      `Geopoly endian decoding and float32 arithmetic ${littleEndian}/${index}`,
      [],
      "SELECT hex(geopoly_blob(?1)) AS b, geopoly_json(?1) AS j, geopoly_svg(?1) AS s, geopoly_area(?1) AS a, hex(geopoly_bbox(?1)) AS bb",
      [polygonBlob(coordinates, littleEndian)],
    );
  }
}

parity(
  "Geopoly group_bbox groups and ignores only native error-status inputs",
  [
    "CREATE TABLE geopoly_inputs(g TEXT,p)",
    `INSERT INTO geopoly_inputs VALUES ('a','${square}'),('a','${shapes[6]}'),('a',NULL),('b','${shapes[2]}'),('b','bad'),('c','[]'),('d',NULL)`,
  ],
  "SELECT g,hex(geopoly_group_bbox(p)) AS b,geopoly_json(geopoly_group_bbox(p)) AS j FROM geopoly_inputs GROUP BY g ORDER BY g",
);
parity("Geopoly empty aggregate is NULL", [], "SELECT geopoly_group_bbox(p) AS b FROM (SELECT ?1 AS p WHERE 0)", [
  square,
]);
parity(
  "Geopoly aggregate supports FILTER",
  [
    "CREATE TABLE gp_bounds(i INTEGER,p)",
    `INSERT INTO gp_bounds VALUES (1,'${square}'),(2,'${shapes[6]}'),(3,'${shapes[2]}')`,
  ],
  "SELECT hex(geopoly_group_bbox(p) FILTER (WHERE i<3)) AS b FROM gp_bounds",
);
queryErrorParity(
  "Geopoly aggregate cannot be used as a window function",
  [],
  "SELECT geopoly_group_bbox(NULL) OVER ()",
);
parity(
  "Geopoly production debug and zero-argument SVG return NULL",
  [],
  "SELECT geopoly_debug(1) AS d,geopoly_svg() AS s",
);

for (const [name, count] of Object.entries({
  geopoly_blob: 1,
  geopoly_json: 1,
  geopoly_area: 1,
  geopoly_bbox: 1,
  geopoly_ccw: 1,
  geopoly_regular: 4,
  geopoly_xform: 7,
  geopoly_contains_point: 3,
  geopoly_overlap: 2,
  geopoly_within: 2,
  geopoly_debug: 1,
  geopoly_group_bbox: 1,
})) {
  for (const args of [[], Array.from({ length: count + 1 }, () => "NULL")]) {
    queryErrorParity(`Geopoly arity ${name}(${args.length})`, [], `SELECT ${name}(${args.join(",")})`);
  }
}

matrixBoth("Geopoly sweep-line on seeded convex and concave polygon pairs", (memory, oracle) => {
  let state = 0x73185;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const shape = () => {
    const cx = random() * 10 - 5;
    const cy = random() * 10 - 5;
    const count = 3 + Math.floor(random() * 10);
    const phase = random() * 2 * Math.PI;
    const points = Array.from({ length: count }, (_, index) => {
      const angle = phase + (index * 2 * Math.PI) / count;
      const radius = 0.25 + random() * 6;
      return [cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)];
    });
    if (random() < 0.5) points.reverse();
    points.push(points[0]!);
    return JSON.stringify(points);
  };
  const sql =
    "SELECT geopoly_overlap(?1,?2) AS o,geopoly_within(?1,?2) AS w,geopoly_area(?1) AS a,hex(geopoly_bbox(?1)) AS b";
  for (let i = 0; i < 180; i++) {
    const args = [shape(), shape()];
    const expected = oracle.query(sql, args);
    expect(expected.ok).toBe(true);
    expectParity(memory.query(sql, args), expected, { ignoreWriteCounters: true });
  }
});

parity(
  "Geopoly six-digit formatting follows native truncated scaling at decimal ties",
  [],
  "SELECT geopoly_json(?1) AS j,geopoly_svg(?1) AS s",
  [polygonBlob([25135450, 0, 0, 1, 1, 0], true)],
);
parity(
  "Geopoly affine overflow retains native float32 Infinity and NaN bytes",
  [],
  "SELECT hex(geopoly_xform(?1,1e999,0,0,1,0,0)) AS b,hex(geopoly_regular(0,0,1e999,3)) AS r",
  [square],
);
parity(
  "Geopoly regular converts side count to signed int32",
  [],
  "SELECT geopoly_regular(0,0,1,9223372036854775807) AS a,geopoly_regular(0,0,1,-9223372036854775808) AS b",
);
queryErrorParity(
  "Geopoly group_bbox arity is checked even for no input rows",
  [],
  "SELECT geopoly_group_bbox() AS b WHERE 0",
);
queryErrorParity(
  "Geopoly debug cannot execute through a view",
  ["CREATE VIEW geopoly_debug_view AS SELECT geopoly_debug(1) AS d"],
  "SELECT * FROM geopoly_debug_view",
);

matrixBoth("Geopoly native coordinate grammar and aggregate decode-status mutations", (memory, oracle) => {
  const source = "[[0,0],[1,0],[0,1],[0,0]]";
  const inputs = new Set<string>();
  for (let i = 0; i < source.length; i++) {
    inputs.add(source.slice(0, i) + source.slice(i + 1));
    for (const character of [",", "[", "]", " ", "x"]) inputs.add(source.slice(0, i) + character + source.slice(i));
  }
  for (const value of [
    ".5",
    "-.5",
    "+1",
    "1.",
    "1e",
    "1e+",
    "1e1e1",
    "1e-0",
    "0x10",
    "010",
    "1_0",
    "--1",
    ".",
    "-",
    "1.2.3",
  ]) {
    inputs.add(`[[0,0],[${value},0],[0,1],[0,0]]`);
  }
  const sql = "SELECT hex(geopoly_blob(?1)) AS b,hex(geopoly_group_bbox(?1)) AS g";
  for (const input of inputs) {
    expectParity(memory.query(sql, [input]), oracle.query(sql, [input]), { ignoreWriteCounters: true });
  }
});

matrixBoth("Geopoly float32 bit-pattern rendering area and lossless BLOB round trips", (memory, oracle) => {
  let state = 0x72466;
  const sql = "SELECT geopoly_json(?1) AS j,geopoly_svg(?1) AS s,geopoly_area(?1) AS a,hex(geopoly_blob(?1)) AS b";
  // Includes finite magnitudes, subnormals, infinities and arbitrary NaN payloads.
  for (let i = 0; i < 4000; i++) {
    const bytes = new Uint8Array(28);
    bytes[0] = 1;
    bytes[3] = 3;
    const view = new DataView(bytes.buffer);
    for (let j = 0; j < 6; j++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      view.setUint32(4 + j * 4, state, true);
    }
    expectParity(memory.query(sql, [bytes]), oracle.query(sql, [bytes]), { ignoreWriteCounters: true });
  }
});

errorParity(
  "Geopoly debug cannot be used in CHECK constraints",
  [],
  "CREATE TABLE geopoly_debug_check(x CHECK(geopoly_debug(x)))",
);
errorParity(
  "Geopoly debug cannot be used in generated columns",
  [],
  "CREATE TABLE geopoly_debug_generated(x,y AS (geopoly_debug(x)))",
);
errorParity(
  "Geopoly debug cannot be used in expression indexes",
  ["CREATE TABLE geopoly_debug_indexed(x)"],
  "CREATE INDEX geopoly_debug_index ON geopoly_debug_indexed(geopoly_debug(x))",
);
errorParity(
  "Geopoly debug cannot be used in partial index predicates",
  ["CREATE TABLE geopoly_debug_partial(x)"],
  "CREATE INDEX geopoly_debug_partial_idx ON geopoly_debug_partial(x) WHERE geopoly_debug(x)",
);
errorParity(
  "Geopoly debug cannot execute in triggers even when WHEN is false",
  [
    "CREATE TABLE geopoly_debug_triggered(x)",
    "CREATE TRIGGER geopoly_debug_trigger AFTER INSERT ON geopoly_debug_triggered WHEN 0 BEGIN SELECT geopoly_debug(1); END",
  ],
  "INSERT INTO geopoly_debug_triggered VALUES(1)",
);
errorParity(
  "Geopoly debug cannot execute through an omitted INSERT default",
  ["CREATE TABLE geopoly_debug_default(x DEFAULT(geopoly_debug(1)))"],
  "INSERT INTO geopoly_debug_default DEFAULT VALUES",
);
execParity(
  "Geopoly direct-only default is harmless when supplied explicitly",
  ["CREATE TABLE geopoly_debug_default_explicit(x DEFAULT(geopoly_debug(1)))"],
  "INSERT INTO geopoly_debug_default_explicit VALUES(1)",
);
