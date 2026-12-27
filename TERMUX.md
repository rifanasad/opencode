# opencode for Termux (Android arm64)

This fork of [`anomalyco/opencode`](https://github.com/anomalyco/opencode) ships a Termux-ready Android arm64 build with fork-specific features. The default branch is `termux`; `dev` is a mirror of upstream `dev`.

## Install on Termux

```sh
pkg install -y curl
mkdir -p "$HOME/.local/bin"
curl -fL "https://github.com/rifanasad/opencode/releases/download/termux-latest/opencode-android-arm64" \
  -o "$HOME/.local/bin/opencode"
chmod +x "$HOME/.local/bin/opencode"
export PATH="$HOME/.local/bin:$PATH"
opencode
```

Add the `export PATH` line to `~/.bashrc` if needed.

To verify the downloaded binary against the published checksum:

```sh
curl -fL "https://github.com/rifanasad/opencode/releases/download/termux-latest/opencode-android-arm64.sha256"
sha256sum "$HOME/.local/bin/opencode"
```

The rolling release also publishes `latest.json` (version, asset, SHA-256, commit) and `BUILDINFO.json`.

## Sessions database

Termux builds use channel `stable`, so every release reads and writes `$XDG_DATA_HOME/opencode/opencode-stable.db` (default `~/.local/share/opencode/opencode-stable.db`). Updating the binary via `/update` or re-running the install command keeps the same database and all existing sessions. Do not leave `OPENCODE_DB` pointing at another channel database unless you intentionally want a separate session store; `opencode session export` and `opencode session import` can move a session between database files.

## Updating

Use the built-in `/update` command in the TUI. It reads `latest.json` from this fork's `termux-latest` release, downloads `opencode-android-arm64`, verifies its SHA-256, and atomically replaces the running binary. You can also re-run the install command above.

## Fork features

- **Auto JB** — shared state in `$OPENCODE_CONFIG_DIR/arcode-auto-jb.json` (or `$XDG_CONFIG_HOME/opencode/arcode-auto-jb.json`), an improved TUI dialog with presets and editor, footer status pills, keymap action, and `/autojb` slash command (aliases: `/jailbreak`, `/bypass`).
- **DeepWork** — built-in `deepwork` skill and `/deepwork` command. Runs use adaptive stages and a single project-scoped `.deepwork/runs/<RUN_ID>/PROGRESS.md` file for resumable progress.
- **Fork updater** — Android builds update from this repository's rolling `termux-latest` release instead of upstream's release endpoint.
- **Unlimited `/goal` input** — the objective text has no 4,000-character cap.
- **Clickable background hint** — while a shell tool is running, click the `Press ctrl+b or click…` hint (or press `ctrl+b`) to move it to the background.

## How updates flow

- `.github/workflows/sync-upstream.yml` runs every 15 minutes (and on manual dispatch). It force-mirrors upstream `dev` into this fork's `dev`, then merges `upstream/dev` into `termux`. Conflicting hunks use `-X ours` so fork mechanisms (DeepWork, Auto JB, fork updater, Termux build scripts) are not overwritten, while non-conflicting upstream changes are merged. A guard verifies the custom mechanisms are still present before pushing `termux` and dispatching the build.
- `.github/workflows/build-termux.yml` builds and verifies the Android arm64 binary on GitHub Actions and publishes the rolling `termux-latest` prerelease.
