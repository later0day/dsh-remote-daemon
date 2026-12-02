import { defaultStatePath } from './state.js'

export type CliArguments =
  | {
      command: 'enroll'
      server: string
      token: string
      state: string
      label?: string
    }
  | { command: 'run'; state: string }
  | { command: 'status'; state: string }
  | { command: 'help' }
  | { command: 'version' }

export class ArgumentError extends Error {
  override name = 'ArgumentError'
}

interface ParsedOptions {
  values: Map<string, string>
  help: boolean
}

function parseOptions(args: string[], allowed: ReadonlySet<string>): ParsedOptions {
  const values = new Map<string, string>()
  let help = false

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--help' || argument === '-h') {
      help = true
      continue
    }
    if (argument === undefined || !argument.startsWith('--')) {
      throw new ArgumentError(`unexpected argument: ${argument ?? ''}`)
    }

    const equals = argument.indexOf('=')
    const name = equals === -1 ? argument.slice(2) : argument.slice(2, equals)
    if (!allowed.has(name)) throw new ArgumentError(`unknown option: --${name}`)
    if (values.has(name)) throw new ArgumentError(`duplicate option: --${name}`)

    const value = equals === -1 ? args[index + 1] : argument.slice(equals + 1)
    if (value === undefined || value.length === 0 || (equals === -1 && value.startsWith('--'))) {
      throw new ArgumentError(`option --${name} requires a value`)
    }
    values.set(name, value)
    if (equals === -1) index += 1
  }

  return { values, help }
}

function requireOption(options: Map<string, string>, name: string): string {
  const value = options.get(name)
  if (value === undefined) throw new ArgumentError(`missing required option: --${name}`)
  return value
}

function validateServer(server: string): string {
  let url: URL
  try {
    url = new URL(server)
  } catch {
    throw new ArgumentError('--server must be a valid ws/wss URL')
  }
  if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password) {
    throw new ArgumentError('--server must be a valid ws/wss URL without credentials')
  }
  return url.toString()
}

export function parseArgs(args: string[], env: NodeJS.ProcessEnv = process.env): CliArguments {
  const command = args[0]
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    return { command: 'help' }
  }
  if (command === '--version' || command === '-V' || command === 'version') {
    if (args.length !== 1) throw new ArgumentError('version does not accept arguments')
    return { command: 'version' }
  }

  if (command === 'enroll') {
    const parsed = parseOptions(args.slice(1), new Set(['server', 'token', 'state', 'label']))
    if (parsed.help) return { command: 'help' }
    const label = parsed.values.get('label')
    return {
      command,
      server: validateServer(requireOption(parsed.values, 'server')),
      token: requireOption(parsed.values, 'token'),
      state: parsed.values.get('state') ?? defaultStatePath(env),
      ...(label === undefined ? {} : { label }),
    }
  }

  if (command === 'run' || command === 'status') {
    const parsed = parseOptions(args.slice(1), new Set(['state']))
    if (parsed.help) return { command: 'help' }
    return {
      command,
      state: parsed.values.get('state') ?? defaultStatePath(env),
    }
  }

  throw new ArgumentError(`unknown command: ${command}`)
}

export const USAGE = `Usage:
  dsh-remote-daemon enroll --server <ws/wss URL> --token <token> [--state <path>] [--label <name>]
  dsh-remote-daemon run [--state <path>]
  dsh-remote-daemon status [--state <path>]

Commands:
  enroll  Generate a device key, enroll, and remain connected
  run     Connect using existing device state
  status  Print a non-secret state summary
`
