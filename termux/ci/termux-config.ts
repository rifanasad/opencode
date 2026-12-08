#!/usr/bin/env bun
// Applies the Termux/Bionic dependency delta to a build tree.
//
//   bun termux/ci/termux-config.ts apply [--target DIR]
//   bun termux/ci/termux-config.ts check [--target DIR]
//
// The delta is expressed programmatically because upstream reformats these
// files often. It rewrites the @opentui catalog to the @androidtui fork,
// pins the Bionic native library, removes install hooks that cannot run in
// termux-docker, and relaxes the minimum-release-age gate for the fork.

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const REPO_ROOT = path.resolve(import.meta.dir, "../..")
const versions = JSON.parse(readFileSync(path.join(REPO_ROOT, "termux/versions.json"), "utf8")) as {
  opencode: string
  opentui: { core: string; keymap: string; solid: string; androidArm64Native: string }
}

const SKIP = new Set([".git", ".turbo", "dist", "node_modules", "out"])
const KEYS = ["@opentui/core", "@opentui/keymap", "@opentui/solid"] as const
const want: Record<(typeof KEYS)[number], string> = {
  "@opentui/core": versions.opentui.core,
  "@opentui/keymap": versions.opentui.keymap,
  "@opentui/solid": versions.opentui.solid,
}
const alias: Record<(typeof KEYS)[number], string> = {
  "@opentui/core": `npm:@androidtui/core@${versions.opentui.core}`,
  "@opentui/keymap": `npm:@androidtui/keymap@${versions.opentui.keymap}`,
  "@opentui/solid": `npm:@androidtui/solid@${versions.opentui.solid}`,
}

function parseArgs() {
  const args = process.argv.slice(2)
  const mode = args[0] ?? "check"
  let target = REPO_ROOT
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "--target" && args[index + 1]) target = path.resolve(args[++index]!)
  }
  return { mode, target }
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"))
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n")
}

function rewriteRange(key: (typeof KEYS)[number], value: string): string {
  if (value.startsWith("npm:@androidtui/")) return alias[key]
  const prefix = value.match(/^([\^~]|>=)/)?.[0] ?? ""
  return prefix + want[key]
}

function applyRoot(target: string): string[] {
  const file = path.join(target, "package.json")
  if (!existsSync(file)) return []
  const pkg = readJson(file)
  const changed: string[] = []
  pkg.workspaces ??= {}
  pkg.workspaces.catalog ??= {}
  for (const key of KEYS) {
    if (pkg.workspaces.catalog[key] !== alias[key]) {
      pkg.workspaces.catalog[key] = alias[key]
      changed.push(`catalog ${key}`)
    }
  }
  pkg.overrides ??= {}
  pkg.optionalDependencies ??= {}
  const native = "@opentui/core-android-arm64"
  const nativeAlias = `npm:@androidtui/core-android-arm64@${versions.opentui.androidArm64Native}`
  if (pkg.overrides[native] !== nativeAlias) {
    pkg.overrides[native] = nativeAlias
    changed.push(`override ${native}`)
  }
  if (pkg.optionalDependencies[native] !== nativeAlias) {
    pkg.optionalDependencies[native] = nativeAlias
    changed.push(`optional ${native}`)
  }
  for (const key of ["postinstall", "prepare"]) {
    if (pkg.scripts?.[key] !== undefined) {
      delete pkg.scripts[key]
      changed.push(`scripts.${key}`)
    }
  }
  if (Array.isArray(pkg.trustedDependencies) && pkg.trustedDependencies.length > 0) {
    pkg.trustedDependencies = []
    changed.push("trustedDependencies")
  }
  for (const key of Object.keys(pkg.patchedDependencies ?? {})) {
    if (key.startsWith("@ff-labs/fff-bun@")) {
      delete pkg.patchedDependencies[key]
      changed.push(`patched ${key}`)
    }
  }
  if (changed.length > 0) writeJson(file, pkg)
  return changed
}

async function applyWorkspaces(target: string): Promise<string[]> {
  const changed: string[] = []
  const glob = new Bun.Glob("**/package.json")
  for await (const relative of glob.scan({ cwd: target, dot: false })) {
    if (relative.split("/").some((part) => SKIP.has(part))) continue
    if (relative === "package.json") continue
    const file = path.join(target, relative)
    const pkg = readJson(file)
    let dirty = false
    const rewrite = (map: unknown) => {
      if (!map || typeof map !== "object") return
      const record = map as Record<string, unknown>
      for (const key of KEYS) {
        const value = record[key]
        if (typeof value !== "string") continue
        if (value === "catalog:" || value.startsWith("workspace:")) continue
        const next = value.startsWith("npm:@androidtui/") ? alias[key] : rewriteRange(key, value)
        if (next !== value) {
          record[key] = next
          dirty = true
        }
      }
    }
    rewrite(pkg.dependencies)
    rewrite(pkg.devDependencies)
    rewrite(pkg.peerDependencies)
    rewrite(pkg.workspaces?.catalog)
    if (dirty) {
      writeJson(file, pkg)
      changed.push(relative)
    }
  }
  return changed
}

function applyBunfig(target: string): string[] {
  const file = path.join(target, "bunfig.toml")
  if (!existsSync(file)) return []
  const names = [
    "@androidtui/core",
    "@androidtui/core-android-arm64",
    "@androidtui/keymap",
    "@androidtui/solid",
  ]
  const lines = readFileSync(file, "utf8").split("\n")
  let changed = false
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index]!.match(/^(\s*minimumReleaseAgeExcludes\s*=\s*)\[(.*)\]\s*$/)
    if (!match) continue
    const existing = [...match[2]!.matchAll(/"([^"]+)"/g)].map((item) => item[1]!)
    const missing = names.filter((name) => !existing.includes(name))
    if (missing.length === 0) continue
    lines[index] = `${match[1]}[${[...existing, ...missing].map((name) => JSON.stringify(name)).join(", ")}]`
    changed = true
  }
  if (changed) writeFileSync(file, lines.join("\n"))
  return changed ? ["bunfig minimumReleaseAgeExcludes"] : []
}

function check(target: string): string[] {
  const problems: string[] = []
  const file = path.join(target, "package.json")
  if (!existsSync(file)) return ["no package.json"]
  const pkg = readJson(file)
  for (const key of KEYS) {
    if (pkg.workspaces?.catalog?.[key] !== alias[key]) problems.push(`catalog ${key} is not the @androidtui alias`)
  }
  if (pkg.scripts?.postinstall !== undefined) problems.push("root postinstall is still present")
  if (pkg.scripts?.prepare !== undefined) problems.push("root prepare is still present")
  if (Array.isArray(pkg.trustedDependencies) && pkg.trustedDependencies.length > 0) {
    problems.push("trustedDependencies is not empty")
  }
  return problems
}

const { mode, target } = parseArgs()
if (mode === "apply") {
  const root = applyRoot(target)
  const workspaces = await applyWorkspaces(target)
  const bunfig = applyBunfig(target)
  const total = root.length + workspaces.length + bunfig.length
  console.log(total === 0 ? "termux config already applied" : `applied ${total} change(s):`)
  for (const item of [...root, ...bunfig, ...workspaces]) console.log(`  - ${item}`)
} else if (mode === "check") {
  const problems = check(target)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  console.log("termux config matches termux/versions.json")
} else {
  console.error(`unknown mode: ${mode}`)
  process.exit(2)
}
