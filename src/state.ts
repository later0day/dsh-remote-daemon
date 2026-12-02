import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface DaemonState {
  version: 1
  deviceId: string
  privateKeyPem: string
  publicKeyPem: string
  server: string
  enrolledAt: string
  label?: string
}

const STATE_KEYS = new Set([
  'version',
  'deviceId',
  'privateKeyPem',
  'publicKeyPem',
  'server',
  'enrolledAt',
  'label',
])

export function defaultStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_REMOTE_HOME
  return join(home === undefined || home.length === 0 ? join(homedir(), '.dsh-remote') : resolve(home), 'state.json')
}

function requireNonEmptyString(object: Record<string, unknown>, key: string): string {
  const value = object[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`invalid state: ${key} must be a non-empty string`)
  }
  return value
}

function parseState(value: unknown): DaemonState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid state: expected an object')
  }
  const object = value as Record<string, unknown>
  const unexpected = Object.keys(object).find((key) => !STATE_KEYS.has(key))
  if (unexpected !== undefined) throw new Error(`invalid state: unexpected field ${unexpected}`)
  if (object.version !== 1) throw new Error('invalid state: unsupported version')

  const server = requireNonEmptyString(object, 'server')
  let parsedUrl: URL
  try {
    parsedUrl = new URL(server)
  } catch {
    throw new Error('invalid state: server must be a URL')
  }
  if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
    throw new Error('invalid state: server must use ws or wss')
  }

  const labelValue = object.label
  if (labelValue !== undefined && (typeof labelValue !== 'string' || labelValue.length === 0)) {
    throw new Error('invalid state: label must be a non-empty string when present')
  }

  return {
    version: 1,
    deviceId: requireNonEmptyString(object, 'deviceId'),
    privateKeyPem: requireNonEmptyString(object, 'privateKeyPem'),
    publicKeyPem: requireNonEmptyString(object, 'publicKeyPem'),
    server,
    enrolledAt: requireNonEmptyString(object, 'enrolledAt'),
    ...(typeof labelValue === 'string' ? { label: labelValue } : {}),
  }
}

async function assertPrivateFile(path: string): Promise<void> {
  const stat = await lstat(path)
  if (!stat.isFile()) throw new Error(`state is not a regular file: ${path}`)
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error(`refusing group/world-accessible private-key state: ${path}`)
  }
}

export async function loadState(path: string): Promise<DaemonState> {
  await assertPrivateFile(path)
  let value: unknown
  try {
    value = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`could not parse state: ${message}`)
  }
  return parseState(value)
}

export async function saveState(path: string, state: DaemonState): Promise<void> {
  const validated = parseState(state)
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(directory, 0o700)

  const temporaryPath = join(directory, `.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(temporaryPath, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    if (process.platform !== 'win32') await chmod(temporaryPath, 0o600)
    await rename(temporaryPath, path)
    if (process.platform !== 'win32') await chmod(path, 0o600)

    const directoryHandle = await open(directory, 'r')
    try {
      await directoryHandle.sync()
    } finally {
      await directoryHandle.close()
    }
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}
