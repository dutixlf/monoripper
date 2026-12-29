import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { defineApp, monoripper, type Runtime } from '../../src/index'
import { digest, harness } from '../helpers/controller'
import { until } from '../helpers/control'

const app = defineApp({ project: 'balancing', contexts: { s: { entry: './streams.ts', owns: [{ method: '*', path: '/s/*' }] } } })
async function withReplicas(replicas: number, run: (runtime: Runtime, get: (path: string) => Promise<string>) => Promise<void>) {
  const runtime = await monoripper.serve({ app, root: join(import.meta.dir, '../fixtures/local'), initial: { s: { replicas } }, http: { port: 0 } })
  try { await run(runtime, path => fetch(new URL(path, runtime.url)).then(response => response.text())) } finally { await runtime.stop() }
}

test('requests do not queue behind a replica with a blocked event loop', async () => {
  await withReplicas(2, async (_, get) => {
    let blocked = true
    const blocking = get('/s/block?ms=1500').finally(() => { blocked = false })
    await Bun.sleep(100)
    // One at a time: the blocked replica has an unanswered request, the other one never has.
    for (let index = 0; index < 20; index++) expect(JSON.parse(await get('/s/pid')).pid).toBeNumber()
    expect(blocked).toBe(true)
    await blocking
  })
})

test('open response streams do not push new requests to the other replicas', async () => {
  await withReplicas(2, async (runtime, get) => {
    const streams = [0, 2, 4].map(() => new AbortController())
    try {
      // Three streams on one replica, none on the other: every second request opens a stream.
      for (const stream of streams) { await fetch(new URL('/s/silent', runtime.url), { signal: stream.signal }); await get('/s/pid') }
      const pids = []
      for (let index = 0; index < 4; index++) pids.push(JSON.parse(await get('/s/pid')).pid)
      expect([new Set(pids).size, pids[0] === pids[2], pids[1] === pids[3]]).toEqual([2, true, true])
    } finally { for (const stream of streams) stream.abort() }
  })
})

test('the replica with the fewest unanswered requests is next, in turn among equals', async () => {
  const releases = { [digest('1')]: { api: [{ method: '*', path: '/api/*' }] } }
  const h = await harness({ releases, initial: { api: 3 } })
  expect(h.pool.pick('api')).toBeUndefined()
  await h.controller.initialize()
  const [a, b, c] = h.ready('api')
  const picks = (count: number) => Array.from({ length: count }, () => h.pool.pick('api')!.pid)
  expect(picks(4)).toEqual([a!.pid, b!.pid, c!.pid, a!.pid])
  b!.waiting = 2; c!.waiting = 1
  expect(picks(3)).toEqual([a!.pid, a!.pid, a!.pid])
  a!.waiting = 1
  expect(picks(3)).toEqual([c!.pid, a!.pid, c!.pid])
  c!.draining = true; a!.die()
  await until(() => h.ready('api').length > 0)
  expect(picks(1)).toEqual([b!.pid])
  await h.controller.close()
})

test('a replica that fails at once does not attract the traffic of the others', async () => {
  const h = await harness({ releases: { [digest('1')]: { api: [{ method: '*', path: '/api/*' }] } }, initial: { api: 4 } })
  await h.controller.initialize()
  const [broken] = h.ready('api')
  let failed = 0
  // Every other request stays unanswered, so the broken replica would have the fewest each time.
  for (let index = 0; index < 100; index++) {
    const worker = h.pool.pick('api')!
    worker.waiting++
    if (worker === broken) { failed++; h.pool.answered(worker, index % 2 ? 502 : 500) }
  }
  expect(failed).toBe(25)
  // The failures are forgotten, so a replica that works again gets its share.
  await until(() => broken!.waiting === 0, 3000)
  h.pool.pick('api')!.waiting++
  h.pool.answered(broken!, 200)
  expect(broken!.waiting).toBe(0)
  await h.controller.close()
})

test('under load a failing replica gets no more than its share', async () => {
  await withReplicas(3, async (runtime, get) => {
    const { pid } = JSON.parse(await get('/s/pid')) as { pid: number }
    const counts = { failed: 0, total: 0 }
    const end = performance.now() + 1500
    await Promise.all(Array.from({ length: 12 }, async () => {
      while (performance.now() < end) {
        const response = await fetch(new URL(`/s/fails-on?pid=${pid}&ms=20`, runtime.url))
        await response.text()
        counts.total++
        if (response.status === 500) counts.failed++
      }
    }))
    expect(counts.failed).toBeGreaterThan(0)
    expect(counts.failed / counts.total).toBeLessThan(0.34)
  })
})
