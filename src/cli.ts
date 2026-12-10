#!/usr/bin/env node

import { ArgumentError, parseArgs, USAGE } from './args.js'
import { DAEMON_VERSION, enrollDaemon, runDaemon } from './client.js'
import { stderrLogger } from './log.js'
import { publicKeySha256 } from './protocol.js'
import { loadState } from './state.js'

export function daemonExitCode(command: 'enroll' | 'run', terminal: boolean): number {
  // A terminal device rejection (revoked/auth-failed) is a deliberate stop for
  // an already-enrolled daemon. Exit successfully so supervision does not
  // fight the server by restarting forever. Enrollment failures still fail.
  return terminal && command === 'enroll' ? 1 : 0
}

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

  return daemonExitCode(args.command, result.terminal)
}

// Node resolves the entry module before exposing this flag, so invocation through
// the atomically switched `current` symlink cannot race a second path lookup.
if (import.meta.main) {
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
