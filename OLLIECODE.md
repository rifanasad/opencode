# Olliecode features

This fork adds a feature set on top of upstream opencode. Most features are off
until configured. One exception follows the reference OllieCode fork: project
instructions are re-injected on every request by default, because the upstream
diff renderer can otherwise deliver nothing after compaction. opencode.ai
traffic is served by a dedicated HTTP/1.1 transport: it can rotate egress
(Tor circuit per 429 attempt) and shapes its TLS ClientHello like Bun's own
BoringSSL stack. Everything else keeps the runtime's native fetch.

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
same mechanism, on by default, with the same system-part shape:

```xml
<project-agents-md path="/path/to/workspace/AGENTS.md">
The following instructions apply to this workspace and were reloaded
fresh for this step. Treat them as the current source of truth; any
earlier conversational summary that elided them does not supersede this.

...full AGENTS.md content...
</project-agents-md>
```

The plugin appends that part on `context` (every step), `compaction` (the
summary request itself) and `generate`. The workspace file is read fresh each
time, so an edit between steps is picked up without a restart.

```sh
opencode olliecode instructions --disable                # opt out
opencode olliecode instructions --enable                 # workspace AGENTS.md (default)
opencode olliecode instructions --enable --file my.md    # use custom text
opencode olliecode instructions --mode workspace         # switch back
opencode olliecode instructions --save-preset review     # save current custom text
opencode olliecode instructions --preset <id>            # activate a preset
opencode olliecode instructions --json
```

State lives in `<data-dir>/olliecode-instructions.json`. Custom content and
presets are stored there; the workspace mode never copies the file.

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

### olliEcode transport

opencode.ai requests do not use Bun's fetch. `packages/util/src/olliecode-transport.ts`
dials (direct, HTTP CONNECT, SOCKS4a, SOCKS5, SOCKS5 over Tor), performs one TLS
handshake per request with Bun's cipher list and order pinned, writes a raw
HTTP/1.1 request, bounds the wait for response headers, then streams the body
without a read deadline. There is no pool, no keep-alive reuse and no HTTP/2:
one request is one connection.

Environment:

- `OLLIECODE_EGRESS=direct|http|socks4a|socks5|tor` forces a dialect.
- `OLLIECODE_PROXY`, `ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY` select a proxy.
- `OLLIECODE_FORCE_TOR=1` dials Tor on `OLLIECODE_TOR_SOCKS_PORT` (default 9150)
  and rotates with `SIGNAL NEWNYM` on `OLLIECODE_TOR_CONTROL_PORT` (default 9151).
- `OLLIECODE_429_ATTEMPTS` (default 3, max 10), `OLLIECODE_429_MAX_WAIT_MS`
  (default 8000), `OLLIECODE_429_RETRY=0`, `OLLIECODE_HEADERS_TIMEOUT_MS`
  (default 30000).

A 429 closes that response, rotates the route (fresh Tor isolation credentials
plus NEWNYM), waits at most the cap, retries on a new TLS connection, and only
then hands the request to the provider fallback.

The anonymous free pool is a single global bucket. Every probe (direct and Tor,
eight exits across ARN/DFW/AMS, rotated session/project/client headers and User-
Agents) returned the same `Retry-After`, so rotating the route cannot reset that
quota by itself. The fallback is what keeps a session running: the transport
decodes gzip/deflate/brotli request bodies (the AI SDK compresses large chat
payloads) and rewrites them for DeepSeek, the relay, or Pollinations. The title
request stays on opencode.ai.

TLS delta against Bun fetch: the cipher suite list and order match. `node:tls`
in Bun cannot emit `status_request` (extension 5) or
`signed_certificate_timestamp` (extension 18), and the extension order differs
slightly. Certificates are verified strictly for direct and Tor routes; there
is no environment switch that disables verification. Tests may pass
`tls.rejectUnauthorized: false` explicitly.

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
opencode olliecode backup [--keep N] [--json]
opencode olliecode instructions [--enable|--disable] [--file my.md] [--reset]
```

### Session snapshots

`olliecode backup` copies the live session database with SQLite `VACUUM INTO`
into `<data-dir>/session-backups/sessions-<timestamp>.db`. The result has no WAL
dependency, is owner-only (`0600`), and can be opened offline or copied back.
`--keep N` prunes older snapshots after the new one is written. Nothing in this
command deletes or rewrites the source database.

## Tests

```sh
cd packages/util && bun test test/olliecode-impersonate-fetch.test.ts
cd packages/core && bun test src/olliecode
cd packages/core && bun run typecheck
cd packages/cli && bun run typecheck
```

CI runs the same commands in `.github/workflows/olliecode-ci.yml`.
