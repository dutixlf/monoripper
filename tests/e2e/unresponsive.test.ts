import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { defineApp, monoripper, type RuntimeSettings } from '../../src/index'
import { processStart, sameProcessAlive, until } from '../helpers/control'
import { nodeCluster, ready } from '../helpers/nodes'

const app = defineApp({ project: 'unresponsive', contexts: { s: { entry: './streams.ts', owns: [{ method: '*', path: '/s/*' }] } } })
const start = (recovery: RuntimeSettings['recovery']) => monoripper.serve({ app, root: join(import.meta.dir, '../fixtures/local'), initial: { s: { replicas: 2 } }, http: { port: 0 }, ...(recovery ? { recovery } : {}) })
const { gateway, agent } = nodeCluster('unresponsive')

test('a replica whose event loop stays blocked is killed and replaced; the others keep serving', async () => {
  const runtime = await start({ unresponsiveMs: 1000, backoffMs: 20 })
  try {
    const before = runtime.status().map(worker => worker.pid)
    const blocked = await Promise.race([fetch(new URL('/s/block?ms=20000', runtime.url)).then(response => response.status), Bun.sleep(8000)])
    expect(blocked).toBe(502)
    await until(() => runtime.getStatus().contexts[0]!.restarts === 1 && runtime.status().filter(worker => worker.ready).length === 2)
    const after = runtime.status().map(worker => worker.pid)
    expect(before.filter(pid => after.includes(pid))).toHaveLength(1)
  } finally { await runtime.stop() }
}, 20_000)

test('a shorter block, or a gateway that did not run itself, does not cost a replica', async () => {
  const runtime = await start({ unresponsiveMs: 1000 })
  try {
    const before = runtime.status()
    // At different points between two pings, so that one of the blocks starts just before the next.
    for (const pause of [0, 70, 130, 190]) {
      expect((await fetch(new URL('/s/block?ms=900', runtime.url))).status).toBe(200)
      await Bun.sleep(pause)
    }
    Bun.sleepSync(2500) // This process is the gateway.
    await Bun.sleep(1500)
    expect(runtime.status()).toEqual(before)
  } finally { await runtime.stop() }
}, 20_000)

test('without the option a blocked replica stays', async () => {
  const runtime = await start(undefined)
  try {
    const before = runtime.status()
    expect((await fetch(new URL('/s/block?ms=2500', runtime.url))).status).toBe(200)
    expect(runtime.status()).toEqual(before)
  } finally { await runtime.stop() }
}, 20_000)

test('a node agent kills its own blocked replica, and the controller replaces it', async () => {
  const runtime = await gateway(1, { recovery: { unresponsiveMs: 1000, backoffMs: 20 } })
  await agent('watched', runtime)
  await until(() => ready(runtime).length === 1, 10_000)
  const { pid } = ready(runtime)[0]!, started = processStart(pid)
  const blocked = fetch(new URL('/api/block', runtime.url)).then(response => response.status)
  await until(() => !sameProcessAlive(pid, started), 5000)
  expect(await blocked).toBe(502)
  await until(() => ready(runtime).length === 1 && ready(runtime)[0]!.pid !== pid, 10_000)
}, 40_000)
