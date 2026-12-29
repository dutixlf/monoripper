import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeUnavailableError } from '../../src/cluster'
import { validateRuntimeConfig } from '../../src/config'
import { monoripper, type Ownership, type RuntimeSettings } from '../../src/index'
import { WorkerPool } from '../../src/worker-pool'
import { digest, harness } from '../helpers/controller'
import { processStart, until } from '../helpers/control'
import { failure } from '../helpers/failure'
import { sdk } from '../helpers/releases'

const path = (value: string) => [{ method: '*', path: value }]
const v1 = digest('1'), v2 = digest('2')
const releases: Record<string, Record<string, Ownership[]>> = { [v1]: { a: path('/a/*'), b: path('/b/*'), c: path('/c/*') }, [v2]: { a: path('/a/*') } }
/** Starts take a few milliseconds; `most` is how many ran at once. `at` runs at the start with that number, from 1. */
async function counted(initial: Record<string, number>, settings: Partial<RuntimeSettings> = {}) {
  const state = { now: 0, most: 0, total: 0, at: (_index: number): unknown => undefined }
  const h = await harness({ releases, initial, settings, start: async () => {
    const index = ++state.total
    state.most = Math.max(state.most, ++state.now)
    try { await Bun.sleep(5 + index % 3); await state.at(index) } finally { state.now-- }
  } })
  return { h, state }
}

test('replicas start one by one unless startConcurrency allows more', async () => {
  const { h, state } = await counted({ a: 2, b: 2, c: 2 })
  await h.controller.initialize()
  expect(await h.done((await h.set('a', { replicas: 5 })).id)).toMatchObject({ phase: 'succeeded' })
  expect([state.total, state.most]).toEqual([9, 1])
  await h.controller.close()
})

test('at startup all contexts share the limit; a later change has it for itself', async () => {
  const { h, state } = await counted({ a: 3, b: 3, c: 1 }, { lifecycle: { startConcurrency: 4 } })
  await h.controller.initialize()
  expect([state.total, state.most, h.ready('a').length, h.ready('b').length, h.ready('c').length]).toEqual([7, 4, 3, 3, 1])
  state.most = 0
  expect(await h.done((await h.set('a', { release: v2, replicas: 10 })).id)).toMatchObject({ phase: 'succeeded' })
  expect([state.most, h.ready('a').length, h.alive().length]).toEqual([4, 10, 14])
  await h.controller.close()
})

test('one failed start fails the change, begins no further ones and leaves no candidates behind', async () => {
  const { h, state } = await counted({ a: 1, b: 0, c: 0 }, { lifecycle: { startConcurrency: 3 } })
  await h.controller.initialize()
  const [old] = h.ready('a')
  state.at = index => { if (index === 3) throw new Error('no memory') }
  expect(await h.done((await h.set('a', { release: v2, replicas: 12 })).id)).toMatchObject({ phase: 'failed' })
  expect(state.total).toBeLessThanOrEqual(7) // The initial one, three at once, and at most those that followed an ended one.
  expect(h.alive()).toEqual([old!])
  // All reservations were returned: the full capacity can start again.
  state.at = () => undefined
  expect(await h.done((await h.set('a', { replicas: 60 })).id)).toMatchObject({ phase: 'succeeded' })
  expect(h.pool.free()).toBe(4)
  await h.controller.close()
})

test('recovery keeps the replicas that start in parallel with one that fails', async () => {
  const { h, state } = await counted({ a: 4, b: 0, c: 0 }, { lifecycle: { startConcurrency: 4 }, recovery: { backoffMs: 30 } })
  await h.controller.initialize()
  state.at = index => { if (index === 5) throw new Error('once') }
  for (const worker of h.ready('a')) worker.die()
  await until(() => h.ready('a').length === 3)
  await until(() => h.ready('a').length === 4)
  expect(state.total).toBe(9)
  await h.controller.close()
})

test('a context that cannot start ends a parallel startup with its own error and leaves no process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monoripper-parallel-'))
  try {
    const context = (body: string) => `import { writeFileSync } from 'node:fs'\nimport { defineContext } from ${JSON.stringify(sdk)}
export default defineContext({ async create({ serve }) { writeFileSync(${JSON.stringify(root)} + '/pid-' + process.pid, ''); ${body}; return serve({ fetch: () => new Response() }) } })`
    await writeFile(join(root, 'slow.ts'), context('await Bun.sleep(300)'))
    await writeFile(join(root, 'bad.ts'), context(`await Bun.sleep(100); throw new Error('no database')`))
    const app = { project: 'parallel', contexts: { one: { entry: './slow.ts', owns: path('/one') }, bad: { entry: './bad.ts', owns: path('/bad') }, two: { entry: './slow.ts', owns: path('/two') } } }
    const starting = monoripper.serve({ app, root, initial: { one: { replicas: 2 }, bad: { replicas: 1 }, two: { replicas: 2 } }, http: { port: 0 }, lifecycle: { startConcurrency: 5 } })
    expect(await failure(starting)).toMatchObject({ code: 'CONTEXT_START_FAILED', message: 'bad: no database' })
    const pids = (await readdir(root)).filter(name => name.startsWith('pid-')).map(name => Number(name.slice(4)))
    expect(pids.length).toBeGreaterThan(1)
    expect(pids.filter(pid => processStart(pid) !== undefined)).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a context that cannot start does not cost another one the change it had accepted', async () => {
  const change = async () => {
    const { h, state } = await counted({ a: 1, b: 1, c: 0 })
    await h.controller.initialize()
    state.at = () => Bun.sleep(100)
    const { id } = await h.set('b', { replicas: 3 })
    await until(() => h.controller.operation(id).phase === 'applying')
    const snapshot = h.store.read()
    await h.controller.close()
    return { id, snapshot }
  }
  const { id, snapshot } = await change()
  const h = await harness({ releases, initial: {}, state: next => Object.assign(next, snapshot), settings: { lifecycle: { startConcurrency: 4 } },
    start: async context => { if (context === 'a') throw new Error('no database'); await Bun.sleep(20) } })
  await expect(h.controller.initialize()).rejects.toThrow('no database')
  expect(h.controller.operation(id)).toMatchObject({ phase: 'succeeded', replicas: 3 })
  expect(h.store.current.desired.b).toBe(3)
  await h.controller.close()
  expect(h.alive()).toEqual([])
})

test('a start that falls back from a lost node does not exceed the local capacity', async () => {
  const root = join(import.meta.dir, '../fixtures/local')
  const asked: string[] = []
  const cluster = { placeable: () => [{ id: 'gone', free: 8, replicas: -1 }], startWorker: async (id: string) => { asked.push(id); await Bun.sleep(20); throw new NodeUnavailableError('NODE_UNREACHABLE', 'gone') } }
  const pool = new WorkerPool({ initial: {}, lifecycle: { startConcurrency: 4 } }, () => {}, 2, cluster as never)
  const source = { app: { project: 'capacity', contexts: { s: { entry: join(root, 'streams.ts'), owns: path('/s/*') } } }, cwd: root, release: v1, compatibility: {} as never }
  try {
    expect((await failure(pool.fill('s', 4, source))).code).toBe('NODE_UNREACHABLE')
    expect(asked).toHaveLength(4)
    expect([pool.ready('s').length, pool.processes]).toEqual([2, 2])
  } finally { await pool.stop() }
})

test('startConcurrency is 1 to 64', () => {
  for (const startConcurrency of [1, 64]) validateRuntimeConfig({ initial: {}, lifecycle: { startConcurrency } })
  for (const startConcurrency of [0, 65, 1.5]) expect(() => validateRuntimeConfig({ initial: {}, lifecycle: { startConcurrency } })).toThrow('startConcurrency')
})
