/** Canonical daemon-side confinement for hub-dispatched paths. */
import { constants } from 'node:fs'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

function contained(root: string, target: string): boolean {
  const child = relative(root, target)
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

async function sameFile(handle: FileHandle, path: string): Promise<boolean> {
  const [opened, resolved] = await Promise.all([handle.stat(), stat(path)])
  return opened.dev === resolved.dev && opened.ino === resolved.ino
}

export function isUnavailableRootError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR'
}

async function canonicalRoots(roots: readonly string[]): Promise<readonly string[]> {
  if (roots.length === 0) throw new Error('path operation denied: no remote roots were supplied')
  const canonical: string[] = []
  for (const root of roots) {
    if (!isAbsolute(root)) throw new Error(`path operation denied: root is not absolute: ${root}`)
    try {
      canonical.push(await realpath(root))
    } catch (error) {
      if (!isUnavailableRootError(error)) throw error
    }
  }
  if (canonical.length === 0) throw new Error('path operation denied: none of the configured roots exist on this host')
  return canonical
}

export function rootsFromFrame(frame: Record<string, unknown>): readonly string[] {
  if (!Array.isArray(frame.roots) || !frame.roots.every(root => typeof root === 'string')) {
    throw new Error('path operation denied: remote roots are missing or malformed')
  }
  return frame.roots
}

export function scopeFromFrame(frame: Record<string, unknown>): string | undefined {
  if (frame.scope === undefined) return undefined
  if (typeof frame.scope !== 'string') throw new Error('path operation denied: scope is malformed')
  return frame.scope
}

async function assertAllowed(target: string, roots: readonly string[], scope: string | undefined, source: string): Promise<void> {
  const allowed = await canonicalRoots(roots)
  if (!allowed.some(root => contained(root, target))) {
    throw new Error(`path operation denied: target resolves outside configured roots: ${source}`)
  }
  if (scope === undefined) return
  const canonicalScope = await realpath(scope)
  if (!allowed.some(root => contained(root, canonicalScope)) || !contained(canonicalScope, target)) {
    throw new Error(`path operation denied: target resolves outside operation scope: ${source}`)
  }
}

export async function canonicalExistingPath(path: string, roots: readonly string[], scope?: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`)
  const target = await realpath(path)
  await assertAllowed(target, roots, scope, path)
  return target
}

/** Open first, then validate the opened inode so a symlink swap cannot redirect a read. */
export async function openAllowedFile(path: string, roots: readonly string[], scope?: string): Promise<FileHandle> {
  if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const target = await realpath(path)
    if (!await sameFile(handle, target)) throw new Error(`path operation denied: path changed while it was opened: ${path}`)
    await assertAllowed(target, roots, scope, path)
    return handle
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

export interface WritablePathHandle {
  readonly directory: FileHandle
  /** Descriptor-relative destination on Linux, canonical destination elsewhere. */
  readonly path: string
  readonly canonicalPath: string
}

/** Pin and validate the target's parent directory for the duration of an atomic write. */
export async function openAllowedWritablePath(path: string, roots: readonly string[], scope?: string): Promise<WritablePathHandle> {
  if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`)
  const parentInput = dirname(path)
  const directory = await open(parentInput, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0))
  try {
    const parent = await realpath(parentInput)
    if (!await sameFile(directory, parent)) throw new Error(`path operation denied: parent changed while it was opened: ${path}`)
    const canonicalPath = join(parent, basename(path))
    await assertAllowed(canonicalPath, roots, scope, path)
    // Linux procfs keeps all subsequent operations anchored to this exact open directory.
    const anchoredParent = process.platform === 'linux'
      ? `/proc/self/fd/${String(directory.fd)}`
      : process.platform === 'darwin' ? `/dev/fd/${String(directory.fd)}` : parent
    return { directory, path: join(anchoredParent, basename(path)), canonicalPath }
  } catch (error) {
    await directory.close().catch(() => undefined)
    throw error
  }
}

export async function canonicalWritablePath(path: string, roots: readonly string[], scope?: string): Promise<string> {
  const writable = await openAllowedWritablePath(path, roots, scope)
  await writable.directory.close()
  return writable.canonicalPath
}
