import { serve } from './runtime'
import { MonoripperError, type ReleaseServeOptions, type RuntimeSettings, type ServeOptions } from './definitions'

/** Bun's resolve and syntax errors are not Error instances, and a module with several problems throws an AggregateError. */
export function describe(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length) return error.errors.map(describe).join('\n')
  if (error instanceof MonoripperError) return `${error.code}: ${error.message}`
  const message = (error as { message?: unknown } | undefined)?.message
  return typeof message === 'string' && message ? message : String(error)
}
/** Prints a failed command and sets its exit code: 2 for a wrong command or configuration, 1 for everything else. */
export function reportFailure(error: unknown): void {
  console.error(describe(error))
  process.exitCode ||= error instanceof MonoripperError && ['INVALID_COMMAND', 'INVALID_CONFIG', 'INVALID_ARGUMENT'].includes(error.code) ? 2 : 1
}
export function listenOverrides(host: string | undefined, port: number | undefined): Partial<RuntimeSettings> {
  return host === undefined && port === undefined ? {} : { http: { ...(host !== undefined ? { host } : {}), ...(port !== undefined ? { port } : {}) } }
}

/** Runs the runtime as this process: prints the listening line and stops cleanly on SIGTERM/SIGINT, also during startup. */
export async function serveProcess(load: () => Promise<ServeOptions | ReleaseServeOptions>): Promise<void> {
  const startup = new AbortController()
  let runtime: Awaited<ReturnType<typeof serve>> | undefined
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    startup.abort()
    if (runtime) runtime.stop().then(() => process.exit(0), error => {
      console.error(describe(error))
      process.exit(1)
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  try {
    const settings = await load()
    if (stopping) return
    runtime = await serve({ ...settings, startupSignal: startup.signal })
    if (stopping) { await runtime.stop(); return }
    console.log(JSON.stringify({ event: 'listening', url: runtime.url.href, workers: runtime.status(), ...(runtime.controlAddress ? { controlAddress: runtime.controlAddress } : {}), ...(runtime.adminUrl ? { adminUrl: runtime.adminUrl.href } : {}), ...(runtime.clusterUrl ? { clusterUrl: runtime.clusterUrl.href } : {}) }))
  } catch (error) {
    if (!(stopping && error instanceof MonoripperError && error.code === 'SHUTTING_DOWN')) throw error
  } finally {
    if (!runtime) { process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown) }
  }
}
