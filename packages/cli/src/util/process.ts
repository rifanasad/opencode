import path from "node:path"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined

export function selfCommand() {
  const runtime = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()
  if (runtime !== "bun" && runtime !== "node" && runtime !== "nodejs") return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (runtime === "node" || runtime === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  return [process.execPath, entrypoint]
}

let relaunchRequested = false

/** Ask the CLI teardown to replace this process after all resources are released. */
export function requestRelaunch() {
  relaunchRequested = true
}

export function consumeRelaunch() {
  const requested = relaunchRequested
  relaunchRequested = false
  return requested
}

/** Replace this process with a fresh CLI invocation, keeping its arguments and terminal. */
export function relaunch() {
  const command = selfCommand()
  const [file] = command
  if (!file) throw new Error("Failed to resolve CLI entrypoint")
  const args = [...command, ...process.argv.slice(command.length === 1 ? 1 : 2)]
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
