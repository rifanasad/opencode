#!/usr/bin/env bash
# Build opencode (including the Auto JB TUI plugin) for Android arm64 / Termux.
#
# The build runs on any Linux host with Bun (GitHub Actions ubuntu-latest or a
# Termux device): the @opentui/* catalog is temporarily aliased to
# @androidtui/*@0.9.17, dependencies are installed with all platform optional
# packages so the Bionic libopentui.so is available, and Bun cross-compiles with
# --target=bun-android-arm64. package.json and bun.lock are restored on exit so
# the working tree stays clean.
#
# Output:
#   dist-termux/opencode-android-arm64
#   dist-termux/opencode-android-arm64.sha256
#   dist-termux/BUILDINFO.json
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd -- "$repo"

command -v bun >/dev/null 2>&1 || { echo "build-termux: bun not found" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "build-termux: node not found" >&2; exit 1; }

backup=$(mktemp -d)
cp package.json bun.lock "$backup/"
restore() {
    cp "$backup/package.json" package.json
    cp "$backup/bun.lock" bun.lock
    rm -rf -- "$backup"
}
trap restore EXIT

echo "== Aliasing @opentui/* -> @androidtui/*"
node scripts/termux-opentui-alias.mjs .

echo "== Installing dependencies"
# Only the target's optional packages are needed. On Android/Termux the host
# matches @androidtui/core-android-arm64 directly; on Linux x64 CI runners the
# CPU wildcard lets Bun fetch the arm64 package (the package also declares
# os: ["android", "linux"]) without pulling every platform's binaries.
host_os=$(node -p "process.platform")
host_cpu=$(node -p "process.arch")
install_flags=(--ignore-scripts)
if [ "$host_os" = "linux" ] && [ "$host_cpu" != "arm64" ]; then
    install_flags+=(--cpu="*")
elif [ "$host_os" != "android" ] && [ "$host_os" != "linux" ]; then
    install_flags+=(--os=linux --cpu="*")
fi
bun install "${install_flags[@]}"

# Restore the tracked manifests before building; node_modules is already
# populated with the aliased @androidtui packages.
restore
trap - EXIT

package_version=$(node -p "require('./packages/cli/package.json').version")
version=${OPENCODE_VERSION:-$package_version}
if [ -n "${OPENCODE_TERMUX_BUILD:-}" ]; then
    version="${package_version}-termux.${OPENCODE_TERMUX_BUILD}"
fi
channel=${OPENCODE_CHANNEL:-latest}
echo "== Building opencode android-arm64 (version $version, channel $channel)"
(
    cd packages/cli
    OPENCODE_TARGET=android-arm64 \
    OPENCODE_VERSION="$version" \
    OPENCODE_CHANNEL="$channel" \
        bun run script/build.ts --single --skip-web-ui --skip-ripgrep --skip-install
)

binary=packages/cli/dist/cli-android-arm64/bin/opencode
echo "== Verifying $binary"
node scripts/verify-termux.mjs "$binary"

echo "== Staging dist-termux"
rm -rf dist-termux
mkdir -p dist-termux
cp "$binary" dist-termux/opencode-android-arm64
chmod 755 dist-termux/opencode-android-arm64
(
    cd dist-termux
    sha256sum opencode-android-arm64 > opencode-android-arm64.sha256
)
BINARY="$binary" VERSION="$version" CHANNEL="$channel" node -e '
const crypto = require("node:crypto")
const fs = require("node:fs")
const [binary, version, channel] = process.argv.slice(1)
const buf = fs.readFileSync(binary)
const builtAt = new Date().toISOString()
const sha256 = crypto.createHash("sha256").update(buf).digest("hex")
const info = {
  product: "opencode-termux",
  platform: "android-arm64",
  version,
  channel,
  repository: "rifanasad/opencode",
  asset: "opencode-android-arm64",
  commit: process.env.GITHUB_SHA || null,
  bytes: buf.length,
  sha256,
  builtAt,
}
fs.writeFileSync("dist-termux/BUILDINFO.json", JSON.stringify(info, null, 2) + "\n")
// Metadata fetched by the built-in updater (/update and auto-update).
fs.writeFileSync(
  "dist-termux/latest.json",
  JSON.stringify(
    {
      version,
      asset: "opencode-android-arm64",
      sha256,
      bytes: buf.length,
      commit: info.commit,
      builtAt,
      repository: info.repository,
    },
    null,
    2,
  ) + "\n",
)
' "$binary" "$version" "$channel"

ls -lh dist-termux
