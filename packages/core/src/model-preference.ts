export * as ModelPreference from "./model-preference.js"

import type { FSUtil } from "@opencode/util/fs-util"
import { isRecord } from "@opencode/util/record"
import { Effect } from "effect"

export interface ModelReference {
  readonly providerID: string
  readonly modelID: string
}

const RECENT_LIMIT = 10

export function decodeRecent(value: unknown): ModelReference[] {
  if (!isRecord(value) || !Array.isArray(value.recent)) return []
  const seen = new Set<string>()
  const result: ModelReference[] = []
  for (const item of value.recent) {
    if (!isRecord(item)) continue
    if (typeof item.providerID !== "string" || item.providerID.length === 0) continue
    if (typeof item.modelID !== "string" || item.modelID.length === 0) continue
    const key = `${item.providerID}/${item.modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ providerID: item.providerID, modelID: item.modelID })
    if (result.length === RECENT_LIMIT) break
  }
  return result
}

export const readRecent = Effect.fn("ModelPreference.readRecent")(function* (fs: FSUtil.Interface, file: string) {
  return decodeRecent(yield* fs.readJson(file).pipe(Effect.catch(() => Effect.succeed(undefined))))
})
