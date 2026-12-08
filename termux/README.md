# Termux (Bionic aarch64) build

Upstream releases are glibc or musl; neither runs on Android. This directory
builds the fork against Bionic so the compiled CLI runs in Termux.

## What CI does

`.github/workflows/termux-build.yml` runs on `ubuntu-24.04-arm` and builds inside
`termux/termux-docker:aarch64`:

1. installs the patched Bun pinned in `versions.json` (`bd-loser/bun-termux`);
2. copies the checked-out commit into a writable tree;
3. applies `termux/ci/termux-config.ts`, which aliases the `@opentui/*` catalog
   to the `@androidtui/*` fork and pins its android-arm64 native library;
4. installs dependencies and swaps bun-pty's glibc `.so` for the Bionic build;
5. compiles with `OPENCODE_TARGET=linux-arm64` and verifies the result is an
   aarch64 ELF whose interpreter is Bionic (`linker64`);
6. smoke-tests `opencode --version` and `opencode olliecode show --json`;
7. uploads `opencode`, a sha256 file and a `.tar.gz` as the
   `opencode-termux-aarch64` artifact.

## What the build changes for Bionic

`packages/cli/script/build.ts` disables bytecode and chunk splitting, drops the
`@parcel/watcher` native binding (the watcher falls back to polling), skips the
glibc `@opencode/pty` daemon, and disables Iroh. `OPENCODE_TERMUX=1` marks the
container build as a Termux target because it runs on a Linux kernel.

## Install on a device

```sh
tar xzf opencode-termux-aarch64.tar.gz
install -m 755 opencode "$PREFIX/bin/opencode"
opencode --version
```

Bun is not required at runtime; the binary embeds the patched runtime.

## Known limits

- The persistent PTY service (`@opencode/pty`) is not embedded; only the
  bun-pty backend is available.
- Ripgrep is not embedded. Install it with `pkg install ripgrep`, otherwise grep
  tools report it as missing.
- File watching uses polling, so very large workspaces re-scan more often.
- The embedded web UI is skipped in this build (`--skip-web-ui`); the TUI and
  CLI are complete.
