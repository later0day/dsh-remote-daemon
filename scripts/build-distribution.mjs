#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8'))
const distributionKind = 'dsh-remote-daemon/distribution'

function usage() {
  process.stdout.write(`Usage: build-distribution.mjs [--output <directory>]\n\n`)
}

let outputDirectory = join(repositoryRoot, 'dist', 'remote')
for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index]
  if (argument === '--help' || argument === '-h') {
    usage()
    process.exit(0)
  }
  if (argument === '--output') {
    const value = process.argv[index + 1]
    if (value === undefined || value.length === 0) throw new Error('--output requires a directory')
    outputDirectory = isAbsolute(value) ? value : resolve(process.cwd(), value)
    index += 1
    continue
  }
  throw new Error(`unknown argument: ${argument}`)
}

outputDirectory = resolve(outputDirectory)
if (
  outputDirectory === repositoryRoot
  || outputDirectory === dirname(repositoryRoot)
  || outputDirectory === dirname(outputDirectory)
) {
  throw new Error('refusing to replace the repository, its parent, or a filesystem root as the output directory')
}

async function pathExists(path) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function assertReplaceableOutput(directory = outputDirectory) {
  let outputStat
  try {
    outputStat = await lstat(directory)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (!outputStat.isDirectory() || outputStat.isSymbolicLink()) {
    throw new Error(`refusing to replace non-distribution output path: ${directory}`)
  }

  let manifest
  try {
    manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  } catch {
    throw new Error(`refusing to replace existing directory without a valid distribution manifest: ${directory}`)
  }
  if (manifest?.kind !== distributionKind) {
    throw new Error(`refusing to replace existing directory without the ${distributionKind} marker: ${directory}`)
  }
}

const outputParent = dirname(outputDirectory)
const backupDirectory = join(outputParent, `.${basename(outputDirectory)}.previous`)

async function recoverInterruptedReplacement() {
  if (!await pathExists(backupDirectory)) return
  await assertReplaceableOutput(backupDirectory)
  if (await pathExists(outputDirectory)) {
    await assertReplaceableOutput()
    await rm(backupDirectory, { recursive: true })
  } else {
    await rename(backupDirectory, outputDirectory)
    process.stdout.write(`Recovered previous distribution at ${outputDirectory}\n`)
  }
}

await recoverInterruptedReplacement()
await assertReplaceableOutput()

const npmCli = process.env.npm_execpath
const npmCommand = npmCli === undefined
  ? { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefix: [] }
  : { command: process.execPath, prefix: [npmCli] }

function runNpm(arguments_, cwd = repositoryRoot) {
  const result = spawnSync(npmCommand.command, [...npmCommand.prefix, ...arguments_], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    process.stderr.write(result.stdout)
    process.stderr.write(result.stderr)
    throw new Error(`npm ${arguments_.join(' ')} failed with exit code ${result.status ?? 'unknown'}`)
  }
  return result.stdout
}

process.stdout.write('Building daemon package...\n')
runNpm(['run', 'build'])

await mkdir(outputParent, { recursive: true })
const stagingDirectory = await mkdtemp(join(outputParent, `.${basename(outputDirectory)}.tmp-`))
const packageWorkspace = await mkdtemp(join(outputParent, '.dsh-remote-package.tmp-'))

try {
  await Promise.all([
    copyFile(join(repositoryRoot, 'package.json'), join(packageWorkspace, 'package.json')),
    copyFile(join(repositoryRoot, 'package-lock.json'), join(packageWorkspace, 'package-lock.json')),
    copyFile(join(repositoryRoot, 'README.md'), join(packageWorkspace, 'README.md')),
    copyFile(join(repositoryRoot, 'README.zh-CN.md'), join(packageWorkspace, 'README.zh-CN.md')),
    copyFile(join(repositoryRoot, 'LICENSE'), join(packageWorkspace, 'LICENSE')),
    cp(join(repositoryRoot, 'lib'), join(packageWorkspace, 'lib'), { recursive: true }),
  ])
  runNpm(['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], packageWorkspace)
  // node-pty ships Windows prebuilds the Linux/macOS-only installer can never
  // load; dropping them keeps the verified tarball ~4x smaller.
  await rm(join(packageWorkspace, 'node_modules', 'node-pty', 'prebuilds', 'win32-ia32'), { recursive: true, force: true })
  await rm(join(packageWorkspace, 'node_modules', 'node-pty', 'prebuilds', 'win32-x64'), { recursive: true, force: true })
  await rm(join(packageWorkspace, 'node_modules', 'node-pty', 'prebuilds', 'win32-arm64'), { recursive: true, force: true })
  const packOutput = runNpm(['pack', '--json', '--pack-destination', stagingDirectory], packageWorkspace)
  let packResult
  try {
    const parsed = JSON.parse(packOutput)
    packResult = parsed[0]
  } catch (error) {
    throw new Error(`could not parse npm pack output: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (packResult === undefined || typeof packResult.filename !== 'string') {
    throw new Error('npm pack did not report a package filename')
  }
  await rm(packageWorkspace, { recursive: true, force: true })

  const packageFile = basename(packResult.filename)
  const packagePath = join(stagingDirectory, packageFile)
  const packageBytes = await readFile(packagePath)
  const sha256 = createHash('sha256').update(packageBytes).digest('hex')

  await copyFile(join(repositoryRoot, 'scripts', 'install.sh'), join(stagingDirectory, 'install.sh'))
  await writeFile(
    join(stagingDirectory, 'manifest.json'),
    `${JSON.stringify({ kind: distributionKind, version: packageJson.version, packageFile, sha256 }, null, 2)}\n`,
    'utf8',
  )

  await assertReplaceableOutput()
  const replacingExisting = await pathExists(outputDirectory)
  if (replacingExisting) await rename(outputDirectory, backupDirectory)
  try {
    await rename(stagingDirectory, outputDirectory)
  } catch (error) {
    if (replacingExisting && !await pathExists(outputDirectory)) {
      await rename(backupDirectory, outputDirectory)
    }
    throw error
  }
  if (replacingExisting) await rm(backupDirectory, { recursive: true })
  process.stdout.write(`Distribution written to ${outputDirectory}\n`)
  process.stdout.write(`Package: ${packageFile}\nSHA-256: ${sha256}\n`)
} catch (error) {
  await Promise.all([
    rm(stagingDirectory, { recursive: true, force: true }),
    rm(packageWorkspace, { recursive: true, force: true }),
  ])
  throw error
}
