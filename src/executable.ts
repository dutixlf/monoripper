import { parseArgs } from 'node:util'
import { appFrom, resolveRuntimeConfig } from './config'
import { MonoripperError } from './definitions'
import { type EmbeddedApp, setEmbeddedApp, workerFlag } from './embedded'
import { listenOverrides, reportFailure, serveProcess } from './serve-process'

const usage = `Options:
  --host <host>  overrides http.host
  --port <port>  overrides http.port`

/** Entry point of an executable built by `monoripper compile`: the gateway, or one replica when the gateway starts it. */
export async function runExecutable(embedded: EmbeddedApp): Promise<void> {
  setEmbeddedApp(embedded)
  const args = process.argv.slice(2)
  if (args[0] === workerFlag && process.send) { await import('./worker'); return }
  try {
    let values: { host?: string; port?: string; help?: boolean }
    try { ({ values } = parseArgs({ args, strict: true, options: { host: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })) }
    catch (error) { throw new MonoripperError('INVALID_COMMAND', `${error instanceof Error ? error.message : 'Invalid options'}\n${usage}`) }
    if (values.help) { console.log(usage); return }
    if (values.port !== undefined && !(/^\d{1,5}$/.test(values.port) && Number(values.port) <= 65535)) {
      throw new MonoripperError('INVALID_COMMAND', `--port must be an integer from 0 to 65535, got ${JSON.stringify(values.port)}`)
    }
    // The source tree is gone: relative paths of the config start from the working directory.
    const root = process.cwd()
    await serveProcess(async () => {
      const options = await resolveRuntimeConfig((await embedded.config()).default, root, listenOverrides(values.host, values.port === undefined ? undefined : Number(values.port)),
        async () => ({ app: appFrom(await embedded.app()), root }))
      if (!options.app) return options // serve() refuses releases in an executable.
      for (const kind of ['contexts', 'resources'] as const) for (const name of Object.keys(options.app[kind] ?? {})) {
        if (!Object.hasOwn(embedded[kind], name)) throw new MonoripperError('INVALID_CONFIG', `${kind}.${name} was not in the app manifest when this executable was built`)
      }
      return options
    })
  } catch (error) { reportFailure(error) }
}
