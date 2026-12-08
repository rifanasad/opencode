import { describe, expect, test } from "bun:test"
import { globMatch, listProfiles, renderProfile, selectProfile, validateProfiles, type PromptsConfig } from "./prompts"

const ref = { providerID: "openai", id: "gpt-5" }

const config: PromptsConfig = {
  enabled: true,
  active: "review",
  profiles: {
    review: { instructions: "Review for correctness.", providers: ["open*"], models: ["gpt-*"] },
    other: { instructions: "Other.", providers: ["anthropic"] },
    disabled: { instructions: "Disabled.", enabled: false },
  },
}

describe("globMatch", () => {
  test("matches exact and wildcard patterns", () => {
    expect(globMatch("gpt-5", "gpt-5")).toBe(true)
    expect(globMatch("gpt-*", "gpt-5")).toBe(true)
    expect(globMatch("*-5", "gpt-5")).toBe(true)
    expect(globMatch("gpt-*", "gpt-5-mini")).toBe(true)
    expect(globMatch("gpt-*", "claude")).toBe(false)
    expect(globMatch("a.b", "axb")).toBe(false)
  })
})

describe("selectProfile", () => {
  test("selects the active profile when it matches", () => {
    expect(selectProfile(config, ref)).toEqual({
      key: "review",
      name: "review",
      instructions: "Review for correctness.",
    })
  })

  test("does nothing when disabled or unconfigured", () => {
    expect(selectProfile(undefined, ref)).toBeUndefined()
    expect(selectProfile({ ...config, enabled: false }, ref)).toBeUndefined()
    expect(selectProfile({ ...config, active: undefined }, ref)).toBeUndefined()
  })

  test("does not inject a mismatched or disabled profile", () => {
    expect(selectProfile({ ...config, active: "other" }, ref)).toBeUndefined()
    expect(selectProfile({ ...config, active: "disabled" }, ref)).toBeUndefined()
    expect(selectProfile({ ...config, active: "missing" }, ref)).toBeUndefined()
  })

  test("auto picks the first enabled matching profile in key order", () => {
    const auto: PromptsConfig = {
      enabled: true,
      active: "auto",
      profiles: {
        zeta: { instructions: "z", providers: ["openai"] },
        alpha: { instructions: "a", models: ["gpt-5"] },
        beta: { instructions: "b", enabled: false },
      },
    }
    expect(selectProfile(auto, ref)?.key).toBe("alpha")
  })
})

describe("renderProfile", () => {
  test("renders a heading and body", () => {
    expect(renderProfile({ key: "k", name: "Review", instructions: " Check this. " })).toBe(
      "# Prompt profile: Review\n\nCheck this.",
    )
  })

  test("truncates at the limit", () => {
    const text = renderProfile({ key: "k", name: "K", instructions: "abcdefghij" }, 4)
    expect(text).toContain("abcd")
    expect(text).toContain("[profile truncated: 6 more characters]")
  })
})

describe("validateProfiles and listProfiles", () => {
  test("reports missing active profiles and empty instructions", () => {
    const problems = validateProfiles({
      enabled: true,
      active: "nope",
      profiles: { empty: { instructions: "  " } },
    })
    expect(problems.some((problem) => problem.includes('"nope" does not exist'))).toBe(true)
    expect(problems.some((problem) => problem.includes('profile "empty" has no instructions'))).toBe(true)
  })

  test("accepts a valid configuration", () => {
    expect(validateProfiles(config)).toEqual([])
  })
  test("lists profiles with enabled state", () => {
    expect(listProfiles(config)).toEqual([
      { key: "disabled", name: "disabled", enabled: false },
      { key: "other", name: "other", enabled: true },
      { key: "review", name: "review", enabled: true },
    ])
  })
})
