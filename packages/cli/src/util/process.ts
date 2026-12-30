import path from "node:path"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined

function runtime(execPath: string) {
  const name = path.basename(execPath, path.extname(execPath)).toLowerCase()
  return name === "bun" || name === "node" || name === "nodejs" ? name : undefined
}

export function selfCommand() {
  const current = runtime(process.execPath)
  if (!current) return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (current === "node" || current === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  return [process.execPath, entrypoint]
}

let relaunchRequested: { readonly sessionID?: string } | undefined

/** Ask the CLI teardown to replace this process after all resources are released. */
export function requestRelaunch(sessionID?: string) {
  relaunchRequested = { sessionID }
}

export function consumeRelaunch() {
  const requested = relaunchRequested
  relaunchRequested = undefined
  return requested
}

/**
 * Drop one-shot launcher inputs and, when relaunching into an active session, replace the
 * original session selection so the new process opens that exact session.
 */
export function relaunchArgs(args: readonly string[], sessionID?: string) {
  const next: string[] = []
  const selectSession = () => {
    if (sessionID) next.push("--session", sessionID)
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) continue
    if (arg === "--") {
      selectSession()
      next.push(...args.slice(index))
      return next
    }
    if (arg === "-p" || arg === "--prompt") {
      index++
      continue
    }
    if (arg.startsWith("--prompt=") || arg.startsWith("-p=")) continue
    if (sessionID) {
      if (arg === "-c" || arg === "--continue") continue
      if (arg === "-s" || arg === "--session") {
        index++
        continue
      }
      if (arg.startsWith("--session=") || (arg.startsWith("-s") && arg.length > 2)) continue
    }
    next.push(arg)
  }
  selectSession()
  return next
}

function isVirtualEntrypoint(value: string | undefined) {
  return !!value && (value.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(value))
}

/** Build the execve argv for a relaunch; compiled Bun binaries carry their virtual entrypoint in argv[1]. */
export function relaunchArgv(command: readonly string[], argv: readonly string[], sessionID?: string) {
  const skip = command.length > 1 || isVirtualEntrypoint(argv[1]) ? 2 : 1
  return [...command, ...relaunchArgs(argv.slice(skip), sessionID)]
}

/** Replace this process with a fresh CLI invocation, keeping its arguments and terminal. */
export function relaunch(sessionID?: string) {
  const command = selfCommand()
  const [file] = command
  if (!file) throw new Error("Failed to resolve CLI entrypoint")
  const args = relaunchArgv(command, process.argv, sessionID)
  const execve = (process as typeof process & {
    execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never
  }).execve
  if (typeof execve !== "function") return false
  execve(file, args, process.env)
  return true
}

function nodeFlags() {
  return process.execArgv.flatMap((arg, index, args) => {
    if (index > 0 && args[index - 1] === "--conditions") return []
    if (arg === "--conditions") return args[index + 1] ? [arg, args[index + 1]] : []
    if (arg.startsWith("--conditions=")) return [arg]
    if (
      arg === "--experimental-ffi" ||
      arg === "--use-system-ca" ||
      arg === "--enable-source-maps" ||
      arg === "--no-addons"
    )
      return [arg]
    if (arg === "--no-warnings" || arg.startsWith("--disable-warning=")) return [arg]
    return []
  })
}
