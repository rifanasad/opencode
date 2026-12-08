#!/data/data/com.termux/files/usr/bin/bash
# Runs INSIDE termux-docker:aarch64 on an arm64 GitHub runner.
#
# The checked-out fork is mounted read-only at /workspace; the build tree is a
# git-archive copy under $HOME so bun install can write to it. The finished
# binary is published to the writable /out mount.
#
# Env inputs come from /out/build-env.sh because termux-docker drops inherited
# environment when it switches to the unprivileged user.

set -euo pipefail

if [ -f /out/build-env.sh ]; then
  # shellcheck disable=SC1091
  . /out/build-env.sh
fi
OPENCODE_CHANNEL="${OPENCODE_CHANNEL:-termux}"
OPENCODE_VERSION="${OPENCODE_VERSION:-2.4.5-termux.ci}"

echo "=== diag ==="
id || true
echo "HOME=$HOME PREFIX=${PREFIX:-unset}"
echo "OPENCODE_VERSION=$OPENCODE_VERSION OPENCODE_CHANNEL=$OPENCODE_CHANNEL"
echo "==========="

PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
# Pin the canonical mirror so package versions stay consistent.
echo "deb https://packages.termux.dev/apt/termux-main stable main" > "$PREFIX_DIR/etc/apt/sources.list"
apt update -y
apt install -y git python curl dpkg tar

VERSIONS=/workspace/termux/versions.json
BUN_VERSION="$(python3 -c "import json;print(json.load(open('$VERSIONS'))['bunTermux']['version'])")"
echo "→ installing bun-termux $BUN_VERSION"
# Termux has no writable /tmp; mktemp honours TMPDIR.
BUN_DEB="$(mktemp)"
curl -fsSL --retry 3 -o "$BUN_DEB" \
  "https://github.com/bd-loser/bun-termux/releases/download/v${BUN_VERSION}/bun_${BUN_VERSION}_aarch64.deb"
dpkg -i "$BUN_DEB"
rm -f "$BUN_DEB"
bun --version

BUILD="$HOME/opencode"
rm -rf "$BUILD"
mkdir -p "$BUILD"
git config --global --add safe.directory /workspace
git -C /workspace archive --format=tar HEAD | tar -x -C "$BUILD"
cd "$BUILD"

# Rewrite the @opentui catalog to @androidtui, drop install hooks that cannot
# run here, and pin the Bionic native library.
bun termux/ci/termux-config.ts apply
bun install

# bun-pty's npm prebuilt is glibc-linked. bun-pty resolves its library with a
# statically analysed require(), so replacing the file before compiling is what
# embeds the Bionic build in the executable.
BUN_PTY_URL="$(python3 -c "import json;print(json.load(open('$VERSIONS'))['bunPty']['assetUrl'])")"
BUN_PTY_DIR="$(find "$BUILD/node_modules" -type d -path '*bun-pty/rust-pty/target/release' | head -1 || true)"
if [ -z "$BUN_PTY_DIR" ]; then
  echo "error: bun-pty package not found under node_modules" >&2
  exit 1
fi
echo "→ embedding Bionic bun-pty into $BUN_PTY_DIR"
curl -fsSL --retry 3 -o "$BUN_PTY_DIR/librust_pty_arm64.so" "$BUN_PTY_URL"

python3 - "$BUN_PTY_DIR/librust_pty_arm64.so" <<'PYELF'
import struct, sys
h = open(sys.argv[1], "rb").read(20)
assert h[:4] == b"\x7fELF", "bun-pty: not an ELF"
assert h[4] == 2, "bun-pty: not 64-bit"
assert h[5] == 1, "bun-pty: not little-endian"
machine = struct.unpack_from("<H", h, 18)[0]
assert machine == 183, f"bun-pty: not AArch64 (e_machine={machine})"
PYELF

cd "$BUILD/packages/cli"
# --skip-install: dependencies are installed above; build.ts would otherwise
# re-install opentui/pty for every platform.
# --skip-ripgrep: the published rg is glibc; Termux resolves rg from PATH.
# --skip-web-ui: the embedded web UI needs a node toolchain the image lacks.
OPENCODE_TERMUX=1 \
OPENCODE_TARGET=linux-arm64 \
OPENCODE_CHANNEL="$OPENCODE_CHANNEL" \
OPENCODE_VERSION="$OPENCODE_VERSION" \
  bun run script/build.ts --skip-install --skip-ripgrep --skip-web-ui

BIN="$BUILD/packages/cli/dist/cli-linux-arm64/bin/opencode"
test -f "$BIN"
test -x "$BIN" || chmod +x "$BIN"

echo "=== smoke test ==="
"$BIN" --version
SHOW_JSON="$(mktemp)"
XDG_CONFIG_HOME="$(mktemp -d)" "$BIN" olliecode show --json > "$SHOW_JSON"
head -c 300 "$SHOW_JSON"
echo

# Prove the artifact is Bionic, not a glibc binary that happens to be aarch64.
python3 - "$BIN" <<'PYELF'
import struct, sys
path = sys.argv[1]
data = open(path, "rb").read()
assert data[:4] == b"\x7fELF", "not an ELF"
assert data[4] == 2, "not 64-bit"
assert data[5] == 1, "not little-endian"
machine = struct.unpack_from("<H", data, 18)[0]
assert machine == 183, f"not AArch64 (e_machine={machine})"
e_phoff = struct.unpack_from("<Q", data, 32)[0]
e_phentsize = struct.unpack_from("<H", data, 54)[0]
e_phnum = struct.unpack_from("<H", data, 56)[0]
interp = None
for index in range(e_phnum):
    off = e_phoff + index * e_phentsize
    p_type = struct.unpack_from("<I", data, off)[0]
    if p_type != 3:
        continue
    p_offset = struct.unpack_from("<Q", data, off + 8)[0]
    p_filesz = struct.unpack_from("<Q", data, off + 32)[0]
    interp = data[p_offset : p_offset + p_filesz].rstrip(b"\x00").decode()
print(f"ELF aarch64, interpreter: {interp or '<static>'}")
if interp is not None:
    assert "linker64" in interp or "ld-android" in interp, f"not a Bionic interpreter: {interp}"
PYELF

echo "=== publishing artifact ==="
cp "$BIN" /out/opencode
chmod 0755 /out/opencode
"$BIN" --version > /out/version.txt
sha256sum /out/opencode > /out/opencode.sha256
tar -C /out -czf /out/opencode-termux-aarch64.tar.gz opencode
sha256sum /out/opencode-termux-aarch64.tar.gz > /out/opencode-termux-aarch64.tar.gz.sha256
ls -la /out
echo "=== done ==="
