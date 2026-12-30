import { rmSync } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkApp } from './check'
import { loadApp } from './config'
import { MonoripperError } from './definitions'
import { elysiaDirectory, packageRoot } from './release'

export interface CompileResult { project: string; bun: string; bytes: number; file: string }
/** `compile` of Bun 1.5; the package itself builds with the types of the oldest supported Bun. */
interface AotOptions { aot: true; outfile: string; assets?: string[] }

const fail = (code: string, message: string): never => { throw new MonoripperError(code, message) }
/** The runtime's own modules: sources in this repository, bundled chunks in the installed package. */
const runtimeModule = (name: string) => join(import.meta.dir, name + (import.meta.url.endsWith('.ts') ? '.ts' : '.js'))
const owned = (file: string | undefined) => !!file && resolve(file).startsWith(import.meta.dir + sep)

/** Compiles a source-mode app, the runtime and Bun into one executable with `bun compile`. */
export async function compile(options: { config: string; out: string; assets?: string[]; onWarning?: (message: string) => void }): Promise<CompileResult> {
  if (Bun.semver.order(Bun.version, '1.5.0') < 0) fail('UNSUPPORTED_BUN', `monoripper compile needs Bun 1.5.0 or newer; this is ${Bun.version}`)
  const config = resolve(options.config)
  // Only `app` matters here. The rest may depend on the environment of the machine that runs the executable.
  const settings = (await import(pathToFileURL(config).href)).default as { app?: unknown } | undefined
  if (typeof settings?.app !== 'string' || !settings.app) return fail('INVALID_CONFIG', 'compile needs a source-mode config: one with app, not release')
  const manifest = resolve(dirname(config), settings.app)
  const { app, root } = await loadApp(manifest)
  const diagnostics = checkApp(app, { root })
  if (diagnostics.length) fail('COMPILE_CHECK_FAILED', diagnostics.map(item => `${relative(root, item.file)}:${item.line}:${item.column} ${item.code}: ${item.message}`).join('\n'))
  const load = (path: string) => `() => import(${JSON.stringify(path)})`
  const table = (items: Record<string, { entry: string }> = {}) => `{ ${Object.entries(items).map(([name, item]) => `${JSON.stringify(name)}: ${load(resolve(root, item.entry))}`).join(', ')} }`
  // In the app root, so that the app's own tsconfig.json applies. JavaScript, so that it does not have to satisfy it.
  const entry = join(root, 'monoripper-executable.js')
  const source = `import { runExecutable } from ${JSON.stringify(runtimeModule('executable'))}
await runExecutable({ config: ${load(config)}, app: ${load(manifest)}, contexts: ${table(app.contexts)}, resources: ${table(app.resources)}, elysia: ${elysiaDirectory() !== undefined} })
`
  const out = resolve(options.out)
  const temporary = `${out}.${crypto.randomUUID()}.tmp`
  const remove = () => rmSync(temporary, { force: true })
  process.once('exit', remove)
  try {
    const aot: AotOptions = { aot: true, outfile: temporary, ...(options.assets?.length ? { assets: options.assets.map(path => resolve(path)) } : {}) }
    const build = await Bun.build({
      entrypoints: [entry], files: { [entry]: source }, target: 'bun', throw: false, compile: aot,
      plugins: [{ name: 'monoripper-check', setup(builder) {
        // Only checkApp and pack use TypeScript, 9 MB of source that an executable never runs.
        builder.onResolve({ filter: /^typescript$/ }, args => args.importer.startsWith(packageRoot) ? { path: args.path, external: true } : undefined)
      } }],
    } as Bun.BuildConfig)
    const text = (log: (typeof build.logs)[number]) => `${log.position ? `${log.position.file}:${log.position.line}:${log.position.column} ` : ''}${log.message}`
    if (!build.success) fail('COMPILE_FAILED', build.logs.filter(log => log.level === 'error').map(text).join('\n'))
    // Warnings about the runtime's own code concern commands and modes that an executable does not have.
    // Bun's types call the level `warning`, Bun 1.5.0 calls it `warn`.
    for (const log of build.logs) if (['warn', 'warning'].includes(log.level) && !owned(log.position?.file)) options.onWarning?.(text(log))
    await rename(temporary, out)
    return { project: app.project, bun: Bun.version, bytes: (await stat(out)).size, file: out }
  } finally { process.off('exit', remove); await rm(temporary, { force: true }) }
}
