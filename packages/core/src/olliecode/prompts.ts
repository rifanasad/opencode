/**
 * Prompt profiles.
 *
 * A profile is user-authored instruction text that is appended to the system
 * prompt for the selected model. Profiles cannot change permissions, tools or
 * safety rules; they only add instructions. Selection is explicit: nothing is
 * injected unless `active` names an enabled profile that matches the request.
 */

export interface PromptProfile {
  name?: string
  instructions: string
  enabled?: boolean
  providers?: readonly string[]
  models?: readonly string[]
}

export interface PromptsConfig {
  enabled?: boolean
  active?: string
  profiles?: Readonly<Record<string, PromptProfile>>
  previewLimit?: number
}

export interface ModelRef {
  providerID: string
  id: string
}

export interface Selection {
  key: string
  name: string
  instructions: string
}

const DEFAULT_PREVIEW_LIMIT = 2_000

export function globMatch(pattern: string, value: string): boolean {
  if (pattern === value) return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")
  return new RegExp(`^${escaped}$`).test(value)
}

function matchesList(patterns: readonly string[] | undefined, value: string): boolean {
  if (patterns === undefined || patterns.length === 0) return true
  return patterns.some((pattern) => globMatch(pattern, value))
}

export function matchesProfile(profile: PromptProfile, ref: ModelRef): boolean {
  return matchesList(profile.providers, ref.providerID) && matchesList(profile.models, ref.id)
}

/**
 * Resolves the profile to inject.
 *
 * `active` may be a profile key or `auto`. `auto` picks the first enabled
 * matching profile in key order, which keeps configuration deterministic.
 */
export function selectProfile(prompts: PromptsConfig | undefined, ref: ModelRef): Selection | undefined {
  if (!prompts?.enabled) return undefined
  const profiles = prompts.profiles ?? {}
  const active = prompts.active
  if (active === undefined || active.trim() === "") return undefined

  if (active !== "auto") {
    const profile = profiles[active]
    if (!profile || profile.enabled === false || !matchesProfile(profile, ref)) return undefined
    return { key: active, name: profile.name ?? active, instructions: profile.instructions }
  }

  for (const key of Object.keys(profiles).sort()) {
    const profile = profiles[key]
    if (!profile || profile.enabled === false || !matchesProfile(profile, ref)) continue
    return { key, name: profile.name ?? key, instructions: profile.instructions }
  }
  return undefined
}

/** Renders the profile as a system-prompt section, truncated for previews. */
export function renderProfile(selection: Selection, limit = DEFAULT_PREVIEW_LIMIT): string {
  const heading = `# Prompt profile: ${selection.name}`
  const body = selection.instructions.trim()
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_PREVIEW_LIMIT
  const clipped =
    body.length > max ? `${body.slice(0, max)}\n\n[profile truncated: ${body.length - max} more characters]` : body
  return `${heading}\n\n${clipped}`
}

/** Validation used by the settings command. Returns human-readable problems. */
export function validateProfiles(prompts: PromptsConfig | undefined): string[] {
  const problems: string[] = []
  if (!prompts) return problems
  const profiles = prompts.profiles ?? {}
  if (prompts.active !== undefined && prompts.active !== "auto" && !(prompts.active in profiles)) {
    problems.push(`active profile "${prompts.active}" does not exist`)
  }
  for (const [key, profile] of Object.entries(profiles)) {
    if (key.trim() === "") problems.push("a profile has an empty key")
    if (typeof profile.instructions !== "string" || profile.instructions.trim() === "") {
      problems.push(`profile "${key}" has no instructions`)
    }
    for (const field of ["providers", "models"] as const) {
      for (const pattern of profile[field] ?? []) {
        if (typeof pattern !== "string" || pattern.trim() === "") {
          problems.push(`profile "${key}" has an empty ${field} pattern`)
        }
      }
    }
  }
  return problems
}

/** Profile keys in display order, with their enabled state. */
export function listProfiles(prompts: PromptsConfig | undefined): Array<{ key: string; name: string; enabled: boolean }> {
  return Object.entries(prompts?.profiles ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, profile]) => ({ key, name: profile.name ?? key, enabled: profile.enabled !== false }))
}
