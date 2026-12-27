import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { until } from '../helpers/control'
import { sdk } from '../helpers/releases'

/** The app starts, then its dependency goes away and its replica dies: the operator must see why it does not come back. */
async function run(format: 'text' | 'json') {
  const directory = await mkdtemp(join(tmpdir(), 'monoripper-reasons-'))
  const down = join(directory, 'down')
  await writeFile(join(directory, 'app.ts'), `export default { project: 'reasons', contexts: { api: { entry: './api.ts', owns: [{ method: '*', path: '/api/*' }] } } }`)
  await writeFile(join(directory, 'api.ts'), `import { defineContext } from ${JSON.stringify(sdk)}
export default defineContext({ async create({ serve }) {
  if (await Bun.file(${JSON.stringify(down)}).exists()) throw new Error('dependency "queue" is down')
  return serve({ routes: { '/api/pid': () => Response.json({ pid: process.pid }) } })
} })`)
  await writeFile(join(directory, 'config.ts'), `export default ${JSON.stringify({ app: './app.ts', initial: { api: { replicas: 1 } }, http: { port: 0 }, logging: { format }, recovery: { backoffMs: 20, maxBackoffMs: 100 } })}`)
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), 'serve', '--config', join(directory, 'config.ts')], { stdout: 'pipe', stderr: 'pipe' })
  let output = '', errors = ''
  const read = async (stream: ReadableStream<Uint8Array>, add: (text: string) => void) => { const decoder = new TextDecoder(); for await (const chunk of stream) add(decoder.decode(chunk, { stream: true })) }
  void read(child.stdout, text => { output += text }); void read(child.stderr, text => { errors += text })
  try {
    await until(() => output.includes('"listening"'), 15_000)
    const listening = output.split('\n').find(line => line.includes('"listening"'))!
    await writeFile(down, '')
    process.kill((JSON.parse(listening) as { workers: { pid: number }[] }).workers[0]!.pid, 'SIGKILL')
    await until(() => errors.includes('dependency') && errors.includes('recovery_scheduled'), 10_000)
    await rm(down)
    await until(async () => (await fetch(new URL('/api/pid', JSON.parse(listening).url))).status === 200, 10_000)
    return errors
  } finally {
    child.kill('SIGTERM')
    await child.exited
    await rm(directory, { recursive: true, force: true })
  }
}

test('text logs name crashed replicas and the reason a replacement cannot start', async () => {
  const errors = await run('text')
  expect(errors).toMatch(/^\[monoripper\] worker_exited context=api worker=\d+ exitCode=137$/m)
  expect(errors).toMatch(/^\[monoripper\] recovery_failed context=api code=CONTEXT_START_FAILED message="api: dependency \\"queue\\" is down"$/m)
}, 40_000)

test('json logs carry the reason as a field', async () => {
  const events = (await run('json')).split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>)
  expect(events).toContainEqual(expect.objectContaining({ event: 'recovery_failed', level: 'error', component: 'monoripper', context: 'api', code: 'CONTEXT_START_FAILED', message: 'api: dependency "queue" is down' }))
}, 40_000)
