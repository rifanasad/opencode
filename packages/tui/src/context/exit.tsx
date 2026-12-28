import { createSimpleContext } from "./helper"

export type ExitOptions = { readonly restart?: boolean }

export type Exit = (reason?: unknown, options?: ExitOptions) => void

export const { use: useExit, provider: ExitProvider } = createSimpleContext({
  name: "Exit",
  init: (input: { exit: Exit }) => input.exit,
})
