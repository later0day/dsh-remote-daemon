import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalExistingPath, canonicalWritablePath, isUnavailableRootError, rootsFromFrame } from '../src/path-policy.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-remote-policy-'))
  directories.push(base)
  const root = join(base, 'allowed')
  const outside = join(base, 'outside')
  await Promise.all([mkdir(root), mkdir(outside)])
  await writeFile(join(root, 'inside.txt'), 'inside')
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(outside, join(root, 'escape'))
  return { root, outside }
}

describe('daemon path policy', () => {
  it('skips roots that are absent or inaccessible to the daemon user', () => {
    expect(isUnavailableRootError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true)
    expect(isUnavailableRootError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(true)
    expect(isUnavailableRootError(Object.assign(new Error('privacy denied'), { code: 'EPERM' }))).toBe(true)
    expect(isUnavailableRootError(Object.assign(new Error('stale path'), { code: 'ENOTDIR' }))).toBe(true)
    expect(isUnavailableRootError(Object.assign(new Error('I/O failure'), { code: 'EIO' }))).toBe(false)
  })

  it('canonicalizes paths inside an allowed root', async () => {
    const { root } = await fixture()
    await expect(canonicalExistingPath(join(root, 'inside.txt'), ['/missing-on-this-host', root]))
      .resolves.toBe(join(root, 'inside.txt'))
    await expect(canonicalWritablePath(join(root, 'new.txt'), [root]))
      .resolves.toBe(join(root, 'new.txt'))
  })

  it('rejects lexical and symlink escapes', async () => {
    const { root, outside } = await fixture()
    await expect(canonicalExistingPath(join(root, '..', 'outside', 'secret.txt'), [root]))
      .rejects.toThrow(/outside configured roots/u)
    await expect(canonicalExistingPath(join(root, 'escape', 'secret.txt'), [root]))
      .rejects.toThrow(/outside configured roots/u)
    await expect(canonicalWritablePath(join(root, 'escape', 'new.txt'), [root]))
      .rejects.toThrow(/outside configured roots/u)
    await expect(canonicalExistingPath(join(outside, 'secret.txt'), []))
      .rejects.toThrow(/no remote roots/u)
  })

  it('allows descendants whose names begin with two dots', async () => {
    const { root } = await fixture()
    const cache = join(root, '..cache')
    await mkdir(cache)
    await writeFile(join(cache, 'entry.txt'), 'entry')

    await expect(canonicalExistingPath(join(cache, 'entry.txt'), [root]))
      .resolves.toBe(join(cache, 'entry.txt'))
  })

  it('enforces a project scope inside the broader configured root', async () => {
    const { root } = await fixture()
    const project = join(root, 'project')
    const sibling = join(root, 'sibling')
    await Promise.all([mkdir(project), mkdir(sibling)])
    await writeFile(join(sibling, 'secret.txt'), 'secret')
    await symlink(sibling, join(project, 'link'))

    await expect(canonicalExistingPath(join(project, 'link', 'secret.txt'), [root], project))
      .rejects.toThrow(/outside operation scope/u)
    await expect(canonicalWritablePath(join(project, 'link', 'new.txt'), [root], project))
      .rejects.toThrow(/outside operation scope/u)
  })

  it('requires an explicit string root list in operation frames', () => {
    expect(() => rootsFromFrame({})).toThrow(/missing or malformed/u)
    expect(() => rootsFromFrame({ roots: ['/safe', 1] })).toThrow(/missing or malformed/u)
    expect(rootsFromFrame({ roots: ['/safe'] })).toEqual(['/safe'])
  })
})
