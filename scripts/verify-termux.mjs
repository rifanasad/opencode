#!/usr/bin/env node
// Verify an opencode binary built for Android arm64 (Termux).
//
// Checks the ELF header, the embedded Android OpenTUI native library markers,
// the Auto JB core/config markers, and that the binary is a Bun standalone
// executable large enough to carry embedded assets. Prints a BUILDINFO-style
// summary and exits non-zero on any failed check.
//
// Usage:
//   node scripts/verify-termux.mjs <binary>

import crypto from "node:crypto"
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node scripts/verify-termux.mjs <binary>")
  process.exit(2)
}

const checks = []
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? "[ok]  " : "[FAIL]"} ${name}${detail ? ` (${detail})` : ""}`)
}

let buf
try {
  buf = fs.readFileSync(file)
} catch (error) {
  console.error(`verify-termux: cannot read ${file}: ${error.message}`)
  process.exit(1)
}

const elfMagic = buf.length >= 20 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46
check("ELF header", elfMagic)
check("64-bit ELF", buf[4] === 2, `class=${buf[4]}`)
check("little-endian ELF", buf[5] === 1, `data=${buf[5]}`)
check("aarch64 machine", elfMagic && buf.readUInt16LE(18) === 183, `machine=${elfMagic ? buf.readUInt16LE(18) : "n/a"}`)
check("Bun standalone executable size", buf.length > 50 * 1024 * 1024, `${(buf.length / 1024 / 1024).toFixed(1)} MiB`)

const markers = [
  ["Android OpenTUI native package", "@androidtui/core-android"],
  ["OpenTUI embedded native library", "libopentui-"],
  ["Auto JB shared config file", "arcode-auto-jb.json"],
  ["Auto JB TUI plugin id", "opencode.autojb"],
  ["Auto JB TUI dialog", "Replaces workspace AGENTS.md while on"],
  ["DeepWork built-in skill path", "skill://deepwork/SKILL.md"],
  ["DeepWork progress file", ".deepwork/runs/<RUN_ID>/PROGRESS.md"],
  ["DeepWork run kickoff", "A DeepWork run is now active for this project"],
  ["Fork update repository", "rifanasad/opencode"],
  ["Fork update release tag", "termux-latest"],
  ["Active directory scratch store", "$opencode_experimental_active_directory"],
]
for (const [label, marker] of markers) {
  check(label, buf.includes(Buffer.from(marker)), marker)
}

const failed = checks.filter((item) => !item.ok)
if (failed.length > 0) {
  console.error(`\nverify-termux: FAIL (${failed.length} check(s))`)
  process.exit(1)
}

const info = {
  file,
  bytes: buf.length,
  sha256: crypto.createHash("sha256").update(buf).digest("hex"),
  platform: "android-arm64",
}
console.log(JSON.stringify(info, null, 2))
