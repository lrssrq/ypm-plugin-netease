// Build the runtime package from the current working tree. The tar.gz writer is
// implemented here (ustar + gzip) so Unix executable bits are explicit even
// when packaging on Windows. The zip uses Windows bsdtar's auto format.
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--tag")) {
  throw new Error("Usage: node scripts/package-release.mjs [--tag 1.4.0]");
}
const version = args.length ? args[1] : manifest.version;
if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error("Expected three numeric components without a prefix or suffix, e.g. 1.4.0");
}
const dist = path.join(root, "dist");
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "bsdtar";
const work = path.join(root, ".work");
mkdirSync(work, { recursive: true });
const stageRoot = mkdtempSync(path.join(work, "release-"));
try {
  build(stageRoot);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}

function stageRuntime(stage) {
  mkdirSync(stage);
  const files = ["index.js", "client.js", "models.js", "i18n.js", "icon.jpg", "LICENSE", "README.md", "README.zh-CN.md", "THIRD_PARTY_NOTICES.md"];
  for (const dir of ["locales", "core", "services"]) {
    const extension = dir === "locales" ? ".json" : ".js";
    mkdirSync(path.join(stage, dir));
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(extension)) files.push(path.join(dir, entry.name));
    }
  }
  for (const file of files) {
    const source = path.join(root, file);
    if (!lstatSync(source).isFile()) throw new Error("Invalid runtime file: " + file);
    copyFileSync(source, path.join(stage, file));
  }
  writeFileSync(path.join(stage, "plugin.json"), JSON.stringify({ ...manifest, version }, null, 2) + "\n");
}

function walk(directory, prefix = "") {
  const entries = [];
  for (const name of readdirSync(directory).sort()) {
    const full = path.join(directory, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    const info = statSync(full);
    if (info.isDirectory()) {
      entries.push({ relative: `${relative}/`, full, directory: true });
      entries.push(...walk(full, relative));
    } else if (info.isFile()) entries.push({ relative, full, directory: false });
  }
  return entries;
}
function writeString(buffer, offset, length, value) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error(`tar field too long: ${value}`);
  bytes.copy(buffer, offset);
}
function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}
function header(name, size, mode, type) {
  const block = Buffer.alloc(512, 0);
  writeString(block, 0, 100, name);
  writeString(block, 100, 8, octal(mode, 8));
  writeString(block, 108, 8, octal(0, 8));
  writeString(block, 116, 8, octal(0, 8));
  writeString(block, 124, 12, octal(size, 12));
  writeString(block, 136, 12, octal(1797724800, 12)); // fixed 2026-12-20 UTC mtime
  block.fill(0x20, 148, 156);
  writeString(block, 156, 1, type);
  writeString(block, 257, 6, "ustar\0");
  writeString(block, 263, 2, "00");
  let sum = 0;
  for (const byte of block) sum += byte;
  writeString(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}
function build(stageRoot) {
  const name = "ypm-plugin-netease";
  const stage = path.join(stageRoot, name);
  stageRuntime(stage);
  const zipPath = path.join(stageRoot, name + "-" + version + ".zip");
  const tarPath = path.join(stageRoot, name + "-" + version + ".tar.gz");
  execFileSync(tar, ["-a", "-c", "-f", zipPath, "-C", stageRoot, name]);

  const chunks = [];
  for (const entry of walk(stage, "ypm-plugin-netease")) {
    const mode = entry.directory ? 0o755 : 0o644;
    if (entry.directory) {
      chunks.push(header(entry.relative, 0, mode, "5"));
    } else {
      const data = readFileSync(entry.full);
      chunks.push(header(entry.relative, data.length, mode, "0"));
      chunks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding) chunks.push(Buffer.alloc(padding, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  writeFileSync(tarPath, gzipSync(Buffer.concat(chunks), { level: 9 }));

  const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");
  const contents = dir => walk(dir).filter(e => !e.directory).map(e => [e.relative, sha256(e.full)]);
  const expected = contents(stage);
  const archives = [zipPath, tarPath];
  for (const archive of archives) {
    const extracted = mkdtempSync(path.join(stageRoot, "verify-"));
    execFileSync(tar, ["-xf", archive, "-C", extracted]);
    assert.deepEqual(readdirSync(extracted), [name]);
    assert.deepEqual(contents(path.join(extracted, name)), expected, "Archive content mismatch");
  }

  mkdirSync(dist, { recursive: true });
  const sums = archives.map(file => {
    const basename = path.basename(file);
    copyFileSync(file, path.join(dist, basename));
    return sha256(file) + "  " + basename;
  });
  writeFileSync(path.join(dist, "SHA256SUMS.txt"), sums.join("\n") + "\n");
  console.log(sums.join("\n"));
}
