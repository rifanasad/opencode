export * as ConfigOlliecode from "./olliecode.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

/** A named, user-authored instruction profile. Profiles are instructions, not safety overrides. */
export class PromptProfile extends Schema.Class<PromptProfile>("Config.Olliecode.PromptProfile")({
  name: Schema.String.pipe(optional).annotate({ description: "Display name; defaults to the profile key" }),
  instructions: Schema.String.annotate({ description: "Instructions appended to the system prompt for matching requests" }),
  enabled: Schema.Boolean.pipe(optional).annotate({ description: "Disable a profile without deleting it (default: true)" }),
  providers: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "Provider ids or globs the profile applies to (default: all)",
  }),
  models: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "Model ids or globs the profile applies to (default: all)",
  }),
}) {}

export class Prompts extends Schema.Class<Prompts>("Config.Olliecode.Prompts")({
  enabled: Schema.Boolean.pipe(optional).annotate({ description: "Enable prompt profile injection (default: false)" }),
  active: Schema.String.pipe(optional).annotate({ description: "Key of the profile to inject" }),
  profiles: Schema.Record(Schema.String, PromptProfile).pipe(optional).annotate({
    description: "Named prompt profiles keyed by a stable id",
  }),
  previewLimit: Schema.Int.pipe(optional).annotate({
    description: "Maximum characters shown by a profile preview (default: 2000)",
  }),
}) {}

export class Agents extends Schema.Class<Agents>("Config.Olliecode.Agents")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Append configured instruction files in addition to the built-in AGENTS.md discovery (default: false)",
  }),
  extraFiles: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "Extra instruction files, absolute or relative to the project directory",
  }),
  reportConflicts: Schema.Boolean.pipe(optional).annotate({
    description: "Report duplicate instruction content and headings (default: true)",
  }),
}) {}

export class Quota extends Schema.Class<Quota>("Config.Olliecode.Quota")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Apply per-provider cooldowns and a retry budget to provider rate limits (default: false)",
  }),
  maxAttempts: Schema.Int.pipe(optional).annotate({ description: "Total attempts including the first (default: 4)" }),
  baseDelayMs: Schema.Int.pipe(optional).annotate({ description: "Base backoff in milliseconds (default: 1000)" }),
  maxDelayMs: Schema.Int.pipe(optional).annotate({ description: "Backoff cap in milliseconds (default: 60000)" }),
  jitter: Schema.Number.pipe(optional).annotate({ description: "Jitter factor between 0 and 1 (default: 0.5)" }),
  respectRetryAfter: Schema.Boolean.pipe(optional).annotate({
    description: "Honour Retry-After and reset headers (default: true)",
  }),
  maxRetryAfterMs: Schema.Int.pipe(optional).annotate({
    description: "Longest provider-requested wait that is awaited instead of surfaced (default: 300000)",
  }),
}) {}

export class UserAgent extends Schema.Class<UserAgent>("Config.Olliecode.UserAgent")({
  enabled: Schema.Boolean.pipe(optional).annotate({ description: "Enable User-Agent management (default: false)" }),
  mode: Schema.Literals(["default", "custom"]).pipe(optional).annotate({
    description: "Use the truthful default identity or a custom value (default: default)",
  }),
  value: Schema.String.pipe(optional).annotate({ description: "Custom User-Agent; must not impersonate a browser" }),
  providers: Schema.Record(Schema.String, Schema.String).pipe(optional).annotate({
    description: "Per-provider User-Agent overrides keyed by provider id",
  }),
}) {}

export class Identity extends Schema.Class<Identity>("Config.Olliecode.Identity")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Create and persist a local installation identifier (default: true)",
  }),
}) {}

export class Proxy extends Schema.Class<Proxy>("Config.Olliecode.Proxy")({
  enabled: Schema.Boolean.pipe(optional).annotate({
    description: "Enable explicit proxy routing for supported clients (default: false)",
  }),
  http: Schema.String.pipe(optional).annotate({ description: "HTTP proxy URL" }),
  https: Schema.String.pipe(optional).annotate({ description: "HTTPS proxy URL" }),
  socks5: Schema.String.pipe(optional).annotate({ description: "SOCKS5 proxy URL (socks5:// or socks5h://)" }),
  noProxy: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "Hosts that bypass the proxy (suffix match; * wildcard supported)",
  }),
  providers: Schema.Record(Schema.String, Schema.String).pipe(optional).annotate({
    description: "Per-provider proxy overrides keyed by provider id",
  }),
  connectTimeoutMs: Schema.Int.pipe(optional).annotate({ description: "Connection timeout in milliseconds (default: 10000)" }),
  requestTimeoutMs: Schema.Int.pipe(optional).annotate({ description: "Request timeout in milliseconds (default: 120000)" }),
}) {}

export class Info extends Schema.Class<Info>("Config.Olliecode")({
  enabled: Schema.Boolean.pipe(optional).annotate({ description: "Master switch for the Olliecode feature set" }),
  prompts: Prompts.pipe(optional),
  agents: Agents.pipe(optional),
  quota: Quota.pipe(optional),
  userAgent: UserAgent.pipe(optional),
  identity: Identity.pipe(optional),
  proxy: Proxy.pipe(optional),
  diagnostics: Schema.Boolean.pipe(optional).annotate({ description: "Enable local diagnostics output" }),
}) {}
