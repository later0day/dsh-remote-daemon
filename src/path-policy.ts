/** Canonical daemon-side confinement for hub-dispatched paths. */
import { realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

function contained(root: string, target: string): boolean {
  const child = relative(root, target)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

async function canonicalRoots(roots: readonly string[]): Promise<readonly string[]> {
  if (roots.length === 0) throw new Error('path operation denied: no remote roots were supplied')
  const canonical: string[] = []
  for (const root of roots) {
    if (!isAbsolute(root)) throw new Error(`path operation denied: root is not absolute: ${root}`)
    try {
      canonical.push(await realpath(root))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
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

export async function canonicalWritablePath(path: string, roots: readonly string[], scope?: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`)
  let target: string
  try {
    target = await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    target = join(await realpath(dirname(path)), basename(path))
  }
  await assertAllowed(target, roots, scope, path)
  return target
}
