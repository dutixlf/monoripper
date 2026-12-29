import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectControl, monoripper, type ControlClient, type Runtime } from '../../src/index'
import { breakStorage, digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'
import { failure } from '../helpers/failure'
import { buildRelease, sdk, token, versionedApp } from '../helpers/releases'

const variable = 'RESTART_CONTROL_TOKEN', secret = token()
let root: string
const source = (version: string, broken = false) => `import { defineContext } from ${JSON.stringify(sdk)}
${broken ? `throw new Error('broken ${version}')` : ''}
export default defineContext({ create: ({ serve }) => serve({ async fetch(request) {
  if (request.url.endsWith('/slow')) await Bun.sleep(700)
  return Response.json({ version: '${version}', pid: process.pid })
} }) })
`
beforeAll(async () => { process.env[variable] = secret; root = await mkdtemp(join(tmpdir(), 'monoripper-restart-')) })
afterAll(async () => { delete process.env[variable]; await rm(root, { recursive: true, force: true }) })

type Answer = { version: string; pid: number }
const get = async (runtime: Runtime, path = '/api/x') => { const response = await fetch(new URL(path, runtime.url)); return { status: response.status, ...await response.json() as Answer } }
async function start(state: string, extra: object = {}) {
  await writeFile(join(root, 'api.ts'), source('v1'))
  const runtime = await monoripper.serve({ app: { project: 'restart', contexts: { api: { entry: './api.ts', owns: [{ method: '*', path: '/api/*' }] } } }, root,
    initial: { api: { replicas: 2 } }, http: { port: 0 }, dataDir: join(root, state), control: { port: 0, tokenEnv: variable }, ...extra })
  const client = await connectControl({ address: runtime.controlAddress!, token: secret, project: 'restart' })
  return { runtime, client, stop: async () => { client.close(); await runtime.stop() } }
}
const restart = async (client: ControlClient, requestId: string = crypto.randomUUID()) =>
  client.waitOperation((await client.setContext({ context: 'api', restart: true, requestId, expectedRevision: (await client.getStatus()).revision })).id)

test('a restart replaces every replica with the code on disk while requests keep being answered', async () => {
  const { runtime, client, stop } = await start('swap')
  let running = true
  try {
    const before = runtime.status().map(worker => worker.pid)
    const slow = get(runtime, '/api/slow')
    await Bun.sleep(100)
    await writeFile(join(root, 'api.ts'), source('v2'))
    const seen: Answer[] = [], statuses = new Set<number>()
    const load = Array.from({ length: 4 }, async () => { while (running) { const answer = await get(runtime); statuses.add(answer.status); seen.push(answer) } })
    const operation = await restart(client, 'once')
    expect(operation).toMatchObject({ phase: 'succeeded', replicas: 2, context: 'api' })
    expect(operation.warning).toBeUndefined()
    expect((await slow).version).toBe('v1') // It finished on the replica it had reached.
    await until(() => seen.at(-1)?.version === 'v2')
    running = false
    await Promise.all(load)
    expect([...statuses]).toEqual([200])
    const versions = seen.map(answer => answer.version)
    expect(versions.lastIndexOf('v1')).toBeLessThan(versions.length - 1)
    const after = runtime.status()
    expect(after).toHaveLength(2)
    expect(after.some(worker => before.includes(worker.pid))).toBe(false)
    expect((await client.getStatus()).contexts[0]).toMatchObject({ desiredReplicas: 2, readyReplicas: 2 })

    // Repeating the request returns the first operation, although the revision moved on, and restarts nothing.
    expect((await restart(client, 'once')).id).toBe(operation.id)
    expect(runtime.status().map(worker => worker.pid).sort()).toEqual(after.map(worker => worker.pid).sort())
    // 1.0.0 refuses a state file with fields it does not know, so a rollback needs exactly these.
    const { operations } = JSON.parse(await readFile(join(root, 'swap/state.json'), 'utf8')) as { operations: object[] }
    expect(Object.keys(operations[0]!).sort()).toEqual(['context', 'createdAt', 'id', 'payloadHash', 'phase', 'previousReplicas', 'replicas', 'requestId', 'revision', 'updatedAt'])
  } finally { running = false; await stop() }
})

test('a restart whose new replicas do not start leaves the old ones serving', async () => {
  const { runtime, client, stop } = await start('broken')
  try {
    const before = runtime.status()
    await writeFile(join(root, 'api.ts'), source('v2', true))
    expect(await restart(client)).toMatchObject({ phase: 'failed', error: { code: 'CONTEXT_START_FAILED' } })
    expect(runtime.status()).toEqual(before)
    expect((await get(runtime)).version).toBe('v1')
    expect((await client.getStatus()).contexts[0]).toMatchObject({ desiredReplicas: 2, readyReplicas: 2 })
    await writeFile(join(root, 'api.ts'), source('v3'))
    expect((await restart(client)).phase).toBe('succeeded')
    expect((await get(runtime)).version).toBe('v3')
    expect(runtime.getStatus().contexts[0]!.error).toBeUndefined()
  } finally { await stop() }
})

test('a restart needs room for old and new replicas, a known context, and no other change', async () => {
  const { runtime, client, stop } = await start('limits', { capacity: { maxReplicas: 3 } })
  try {
    const before = runtime.status()
    expect(await restart(client)).toMatchObject({ phase: 'failed', error: { code: 'CAPACITY_EXCEEDED' } })
    expect(runtime.status()).toEqual(before)
    const request = { context: 'api', requestId: 'r', expectedRevision: (await client.getStatus()).revision, restart: true }
    for (const extra of [{ replicas: 1 }, { release: digest('1') }]) expect((await failure(client.setContext({ ...request, ...extra }))).code).toBe('INVALID_ARGUMENT')
    const direct = { ...request, project: 'restart', environment: 'development' }
    for (const extra of [{ replicas: 1 }, { context: 'ghost' }, { restart: 'yes' as never }]) expect((await failure(runtime.setContext({ ...direct, ...extra }))).code).toBe('INVALID_ARGUMENT')
    expect((await failure(client.setContext({ ...request, context: 'ghost' }))).code).toBe(3)
  } finally { await stop() }
})

test('the restart command restarts several contexts and works in release mode', async () => {
  const built = await buildRelease(versionedApp('v1'))
  const runtime = await monoripper.serve({ release: built.file, root, initial: { api: { replicas: 1 }, billing: { replicas: 1 } }, http: { port: 0 }, dataDir: join(root, 'release'), control: { port: 0, tokenEnv: variable } })
  try {
    const before = runtime.status()
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/cli.ts'), 'restart', '--controller', runtime.controlAddress!, '--project', 'shop', '--token-env', variable, '--contexts', 'api,billing', '--wait'],
      { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } })
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(0)
    const { operations } = JSON.parse(output)
    expect(operations.map((operation: { context: string; phase: string }) => [operation.context, operation.phase])).toEqual([['api', 'succeeded'], ['billing', 'succeeded']])
    const after = runtime.status()
    expect(after.map(worker => [worker.context, worker.release]).sort()).toEqual([['api', built.digest], ['billing', built.digest]])
    expect(after.some(worker => before.some(old => old.pid === worker.pid))).toBe(false)
    expect(runtime.getStatus().contexts.map(context => [context.release, context.servingRelease, context.lastGoodRelease])).toEqual(Array(2).fill(Array(3).fill(built.digest)))
  } finally { await runtime.stop() }
})

test('a storage failure during a restart neither repeats it after the switch nor loses it before', async () => {
  const releases = { [digest('1')]: { api: [{ method: '*', path: '/api/*' }] } }
  for (const moment of ['starting', 'draining'] as const) {
    const h = await harness({ releases, initial: { api: 2 } })
    await h.controller.initialize()
    const { project, environment, revision } = h.controller.status()
    let repair = () => {}
    const old = h.ready('api')
    if (moment === 'starting') h.hooks.start = () => { h.hooks.start = () => {}; repair = breakStorage(h.store) }
    else old[0]!.stop = async () => { repair = breakStorage(h.store); old[0]!.die() }
    const operation = await h.controller.set({ project, environment, requestId: moment, expectedRevision: revision, context: 'api', restart: true })
    await until(() => !h.store.healthy)
    expect(h.ready('api').every(worker => old.includes(worker))).toBe(moment === 'starting')
    repair()
    expect(await h.done(operation.id)).toMatchObject({ phase: 'succeeded' })
    expect(h.ready('api')).toHaveLength(2)
    expect(h.ready('api').some(worker => old.includes(worker))).toBe(false)
    expect(h.alive()).toHaveLength(2)
    expect(h.started).toHaveLength(moment === 'starting' ? 6 : 4) // Two candidates of the interrupted attempt were stopped.
    await h.controller.close()
  }
})
