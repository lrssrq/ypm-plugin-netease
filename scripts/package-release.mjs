// Build the runtime package from the current working tree. The tar.gz writer is
// implemented here (ustar + gzip) so Unix executable bits are explicit even
// when packaging on Windows. The zip uses Windows bsdtar's auto format.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(path.join(root, "plugin.json"), "utf8"));
const version = manifest.version;
const stageRoot = path.join(root, ".work", "release-stage");
const stage = path.join(stageRoot, "ypm-plugin-netease");
const dist = path.join(root, "dist");
rmSync(stageRoot, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
mkdirSync(dist, { recursive: true });
// Only runtime files and license/readme notices are shipped. Tests, benchmarks,
// maintenance docs and release tooling stay in the source repository.
const runtimeEntries = ["plugin.json", "index.js", "client.js", "models.js", "i18n.js", "icon.jpg", "LICENSE", "README.md", "README.zh-CN.md", "THIRD_PARTY_NOTICES.md", "locales", "core", "services"];
for (const entry of runtimeEntries) {
  if (!existsSync(path.join(root, entry))) throw new Error(`missing runtime entry ${entry}`);
  cpSync(path.join(root, entry), path.join(stage, entry), { recursive: true });
}
// Avoid shipping a machine-specific build timestamp? build-report is metadata
// only; it contains no credentials and is useful for verifying the binaries.
const zipPath = path.join(dist, `ypm-plugin-netease-${version}.zip`);
const tarPath = path.join(dist, `ypm-plugin-netease-${version}.tar.gz`);
rmSync(zipPath, { force: true });
rmSync(tarPath, { force: true });
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
const zipped = spawnSync(tar, ["-a", "-c", "-f", zipPath, "-C", stageRoot, "ypm-plugin-netease"], { encoding: "utf8" });
if (zipped.error) throw zipped.error;
if (zipped.status !== 0) throw new Error(`zip failed: ${zipped.stderr}`);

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
const checksumFiles = [zipPath, tarPath];
const sums = checksumFiles.map((file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${path.relative(root, file).replaceAll("\\", "/")}`);
writeFileSync(path.join(dist, "SHA256SUMS.txt"), `${sums.join("\n")}\n`, "utf8");
console.log(sums.join("\n"));
