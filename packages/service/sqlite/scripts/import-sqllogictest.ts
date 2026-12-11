/** Pinned SQLLogicTest mirror of SQLite's public upstream corpus. */
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const revision = "c93ac416f05635ff5cc490009add936d9753d01d";
const sha256 = "0b02c1f4ab85a6c3fc69ace07bb05d24a2b256b99503f78700b2832fb1296b80";
const root = resolve(process.env.SQLITE_MEM_SLT_ROOT ?? join(tmpdir(), "mockingbird-sqllogictest/test"));
const full = process.argv.includes("--full");
if (full) {
  mkdirSync(dirname(root), { recursive: true });
  const temporary = mkdtempSync(join(tmpdir(), "mockingbird-slt-download-"));
  try {
    const response = await fetch(`https://codeload.github.com/gregrahn/sqllogictest/tar.gz/${revision}`);
    if (!response.ok) throw new Error(`SQLLogicTest download failed: ${response.status}`);
    const archive = new Uint8Array(await response.arrayBuffer());
    if (createHash("sha256").update(archive).digest("hex") !== sha256)
      throw new Error("SQLLogicTest archive checksum mismatch");
    const path = join(temporary, "corpus.tar.gz");
    await Bun.write(path, archive);
    mkdirSync(root, { recursive: true });
    const extracted = Bun.spawnSync([
      "tar",
      "-xzf",
      path,
      "-C",
      root,
      "--strip-components=2",
      `sqllogictest-${revision}/test`,
    ]);
    if (extracted.exitCode !== 0) throw new Error(new TextDecoder().decode(extracted.stderr));
    await Bun.write(join(root, ".revision"), `${revision}\n${sha256}\n`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
const directory = full || process.env.SQLITE_MEM_SLT_ROOT ? root : join(import.meta.dir, "../vendor/sqllogictest/test");
const files = readdirSync(directory, { recursive: true }).filter(
  (name) => typeof name === "string" && name.endsWith(".test"),
);
if (files.length === 0) throw new Error("SQLLogicTest corpus is empty");
if (full && readFileSync(join(root, ".revision"), "utf8").split("\n")[0] !== revision)
  throw new Error("SQLLogicTest revision mismatch");
console.log(`SQLLogicTest: ${files.length} files at ${directory}; revision ${full ? revision : "vendored sample"}`);
