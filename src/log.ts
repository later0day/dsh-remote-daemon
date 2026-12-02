export type LogLevel = 'info' | 'warn' | 'error'

export interface Logger {
  log(level: LogLevel, message: string, fields?: Readonly<Record<string, string | number>>): void
}

export const stderrLogger: Logger = {
  log(level, message, fields = {}) {
    const suffix = Object.entries(fields)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ')
    process.stderr.write(`${new Date().toISOString()} ${level} ${message}${suffix.length > 0 ? ` ${suffix}` : ''}\n`)
  },
}
