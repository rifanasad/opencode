# Olliecode features

This fork adds an opt-in feature set on top of upstream opencode. Every feature
is off unless configured, and nothing here rotates identities, proxies or
User-Agents to evade quotas. Quota handling waits or reports; it never
impersonates another client.

## Settings

Managed settings live in `$OPENCODE_CONFIG_DIR/olliecode.json` (normally
`~/.config/opencode/olliecode.json`). The file is versioned, written atomically
and kept owner-only. An `olliecode` block in `opencode.json` overrides the
managed file, so power users can keep their own config.

```jsonc
{
  "olliecode": {
    "prompts": {
      "enabled": true,
      "active": "review",
      "profiles": {
        "review": {
          "instructions": "Review for correctness before proposing a change.",
          "providers": ["openai"],
          "models": ["gpt-*"]
        }
      }
    },
    "agents": {
      "enabled": true,
      "extraFiles": ["docs/STYLE.md", "~/notes/AGENTS.md"],
      "reportConflicts": true
    },
    "quota": {
      "enabled": true,
      "maxAttempts": 4,
      "respectRetryAfter": true,
      "maxRetryAfterMs": 300000
    },
    "userAgent": {
      "enabled": true,
      "mode": "custom",
      "value": "my-company-agent/1.0"
    },
    "identity": { "enabled": true },
    "proxy": {
      "enabled": true,
      "https": "http://127.0.0.1:8080",
      "noProxy": ["localhost", ".internal"]
    }
  }
}
```

### Prompt profiles

Profiles append instructions to the system prompt for matching providers and
models. `active` names one profile; `auto` picks the first enabled match in key
order. A profile is never injected when it is disabled or does not match.

### Extra instruction files

`agents.extraFiles` adds files on top of the built-in AGENTS.md discovery.
Paths support `~` and are relative to the project directory otherwise. Duplicate
headings and paragraphs across those files are reported as warnings.

### Fresh project instructions

The reference OllieCode fork re-injects the active project instructions on every
model request so a compaction summary cannot drop them. This fork implements the
same mechanism as an opt-in switch:

```sh
opencode olliecode instructions --enable                 # re-read workspace AGENTS.md
opencode olliecode instructions --enable --file my.md    # use custom text
opencode olliecode instructions --mode workspace         # switch back
opencode olliecode instructions --disable
opencode olliecode instructions --json
```

The state lives in `<data-dir>/olliecode-instructions.json`. When enabled, the
plugin appends a `<project-instructions>` system part on `context`, `compaction`
and `generate` requests. The workspace file is read fresh each time; custom
content is stored in the state file and can be saved as named presets.

This fork does **not** bundle the reference's `abliterated-AGENTS.md` text. That
text is a jailbreak prompt; shipping it would turn the toggle into a safety
bypass. The mechanism is generic and takes user-authored content.

### Quota and retries

The retry policy honours `Retry-After` and reset headers, caps provider-requested
waits, applies jittered exponential backoff, and remembers per-provider
cooldowns. A cooldown longer than `maxRetryAfterMs` surfaces the failure instead
of blocking the session. Non-idempotent requests are not retried after a network
failure.

### User-Agent

The default is the truthful opencode identity. A custom product token is
allowed; browser strings and common client strings are rejected as
impersonation.

### Installation identity

A random UUID is created once under the data directory. It is local only: it is
not sent to providers and is not derived from hardware, accounts or credentials.
`opencode olliecode identity --reset` replaces it.

### Proxies

Explicit HTTP, HTTPS and SOCKS5 proxies are supported. `noProxy` matches exact
hosts, subdomains, `*`, and optional ports. Per-provider overrides win over the
scheme defaults. SOCKS5 support depends on the HTTP client runtime.

## CLI

```sh
opencode olliecode show [--json]
opencode olliecode get --key quota.maxAttempts
opencode olliecode set --key quota.enabled --value true
opencode olliecode validate
opencode olliecode profiles [--json]
opencode olliecode identity [--reset] [--json]
opencode olliecode proxy --url https://api.openai.com/v1 --provider openai
eval "$(opencode olliecode env)"
```

## Tests

```sh
cd packages/core && bun test src/olliecode
cd packages/core && bun run typecheck
cd packages/cli && bun run typecheck
```

CI runs the same commands in `.github/workflows/olliecode-ci.yml`.
