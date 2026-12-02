#!/usr/bin/env node

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArgumentError, parseArgs, USAGE } from './args.js'
import { DAEMON_VERSION, enrollDaemon, runDaemon } from './client.js'
import { stderrLogger } from './log.js'
import { publicKeySha256 } from './protocol.js'
import { loadState } from './state.js'

function signalController(): AbortController {
  const controller = new AbortController()
  const shutdown = (signal: NodeJS.Signals): void => {
    stderrLogger.log('info', 'shutdown requested', { signal })
    controller.abort()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return controller
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    if (error instanceof ArgumentError) {
      process.stderr.write(`Error: ${error.message}\n\n${USAGE}`)
      return 2
    }
    throw error
  }

  if (args.command === 'help') {
    process.stdout.write(USAGE)
    return 0
  }
  if (args.command === 'version') {
    process.stdout.write(`${DAEMON_VERSION}\n`)
    return 0
  }
  if (args.command === 'status') {
    const state = await loadState(args.state)
    process.stdout.write(
      `${JSON.stringify(
        {
          stateVersion: state.version,
          deviceId: state.deviceId,
          server: state.server,
          publicKeySha256: publicKeySha256(state.publicKeyPem),
          enrolledAt: state.enrolledAt,
          ...(state.label === undefined ? {} : { label: state.label }),
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }

  const controller = signalController()
  const result =
    args.command === 'enroll'
      ? await enrollDaemon({
          server: args.server,
          token: args.token,
          statePath: args.state,
          signal: controller.signal,
          ...(args.label === undefined ? {} : { label: args.label }),
        })
      : await runDaemon(await loadState(args.state), { signal: controller.signal })

  return result.terminal ? 1 : 0
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && fileURLToPath(import.meta.url) === resolve(invokedPath)) {
  main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      stderrLogger.log('error', 'fatal error', { error: message })
      process.exitCode = 1
    },
  )
}
